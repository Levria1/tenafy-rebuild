const express = require('express');
const router = express.Router();
const { isGoogleCalendarConfigured } = require('../services/googleCalendar');
const { orgToday } = require('../utils/orgTime');
const { resolveEffectiveCheckoutDate, normalizeDateOnly, diffCalendarDays } = require('../utils/checkoutDate');
const { syncCheckoutNoteToCalendar } = require('./cleaning');

const genId = () => (BigInt(Date.now()) * BigInt(1000000) + BigInt(Math.floor(Math.random() * 1000000))).toString();
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function getMonday(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun
  const diff = day === 0 ? 6 : day - 1; // Mon=0
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().slice(0, 10);
}

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function formatStaffName(first, last) {
  return [first, last].filter(Boolean).join(' ').trim();
}

function formatCheckoutRow(r, gcalConfigured) {
  const resolvedDate = resolveEffectiveCheckoutDate(r.lease_end, r.checkout_date);
  return {
    id: String(r.cn_id),
    lease_id: String(r.lease_id),
    checkout_cleaning_id: r.cc_id ? String(r.cc_id) : null,
    next_lease_id: r.next_lease_id ? String(r.next_lease_id) : null,
    property_id: String(r.property_id),
    property_name: r.property_name,
    unit_name: r.unit_name,
    tenant_name: formatStaffName(r.first_name, r.last_name) || null,
    next_tenant_name: formatStaffName(r.next_first, r.next_last) || null,
    lease_end: normalizeDateOnly(r.lease_end),
    checkout_date: resolvedDate.checkoutDate,
    effective_checkout_date: resolvedDate.effectiveDate,
    next_checkin: normalizeDateOnly(r.next_checkin),
    old_code: r.old_code ?? r.lease_old_code ?? null,
    new_code: r.new_code ?? r.lease_new_code ?? null,
    assigned_user_id: r.assigned_user_id ? String(r.assigned_user_id) : null,
    assigned_user_name: formatStaffName(r.user_first, r.user_last) || null,
    assigned_has_calendar: Boolean(r.user_google_calendar_id),
    gcal_synced: Boolean(r.gcal_event_id),
    gcal_configured: gcalConfigured,
    notes: r.notes || null,
  };
}

async function listActiveStaff(pool, orgId) {
  const [users] = await pool.execute(
    `SELECT id, first_name, last_name, email, google_calendar_id
       FROM user
      WHERE org_id = ? AND status = 1 AND deleted_at IS NULL
      ORDER BY first_name ASC, last_name ASC`,
    [orgId]
  );
  return users.map((u) => ({
    id: String(u.id),
    name: formatStaffName(u.first_name, u.last_name) || u.email || String(u.id),
    has_calendar: Boolean(u.google_calendar_id && String(u.google_calendar_id).trim()),
  }));
}

function resolveStaffInput(staffList, assignedUserId, assignedStaffName) {
  if (assignedUserId !== undefined) {
    if (assignedUserId === null || String(assignedUserId).trim() === '') {
      return { provided: true, userId: null };
    }
    const targetId = String(assignedUserId).trim();
    const match = staffList.find((s) => s.id === targetId);
    if (!match) return { error: `Unknown active staff user_id: ${targetId}` };
    return { provided: true, userId: match.id };
  }
  if (assignedStaffName !== undefined) {
    if (assignedStaffName === null || String(assignedStaffName).trim() === '') {
      return { provided: true, userId: null };
    }
    const needle = String(assignedStaffName).trim().toLowerCase();
    if (needle === 'unassigned' || needle === 'none') {
      return { provided: true, userId: null };
    }
    const exact = staffList.filter((s) => s.name.toLowerCase() === needle);
    if (exact.length === 1) return { provided: true, userId: exact[0].id };
    const partial = staffList.filter((s) => s.name.toLowerCase().includes(needle));
    if (partial.length === 1) return { provided: true, userId: partial[0].id };
    if (partial.length > 1) {
      return { error: `Ambiguous assigned_staff "${assignedStaffName}". Matches: ${partial.map((s) => s.name).join(', ')}` };
    }
    return { error: `No active staff matched "${assignedStaffName}". Available: ${staffList.map((s) => s.name).join(', ')}` };
  }
  return { provided: false };
}

// GET /api/public/checkout-schedule/staff
router.get('/staff', async (req, res) => {
  try {
    const staff = await listActiveStaff(req.pool, req.apiKey.orgId);
    res.json({ code: 200, data: staff });
  } catch (err) {
    console.error('[public/checkout-schedule/staff] error:', err);
    res.status(500).json({ code: 500, message: 'Failed to list staff' });
  }
});

// GET /api/public/checkout-schedule
// Query: week_of=YYYY-MM-DD (defaults to current week Monday) OR from=YYYY-MM-DD&to=YYYY-MM-DD (max 90 days)
// Optional filters: property, unit, staff (user id, name, or "unassigned")
router.get('/', async (req, res) => {
  try {
    const orgId = req.apiKey.orgId;
    const { week_of, from, to, property, unit, staff: staffFilter } = req.query;

    let rangeStart;
    let rangeEnd;
    if (from || to) {
      if (!from || !to || !ISO_DATE_RE.test(String(from)) || !ISO_DATE_RE.test(String(to))) {
        return res.status(400).json({ code: 400, message: 'Provide both from and to in YYYY-MM-DD format.' });
      }
      const span = diffCalendarDays(String(to), String(from));
      if (span == null || span < 0 || span > 90) {
        return res.status(400).json({ code: 400, message: 'Date range must be between 0 and 90 days.' });
      }
      rangeStart = String(from);
      rangeEnd = String(to);
    } else if (week_of) {
      if (!ISO_DATE_RE.test(String(week_of))) {
        return res.status(400).json({ code: 400, message: 'week_of must be YYYY-MM-DD.' });
      }
      rangeStart = String(week_of);
      rangeEnd = addDays(rangeStart, 6);
    } else {
      rangeStart = getMonday(orgToday());
      rangeEnd = addDays(rangeStart, 6);
    }

    const [rows] = await req.pool.execute(
      `SELECT l.id AS lease_id, l.tenant_id, l.unit_id, l.end_date AS lease_end,
              l.unit_information AS lease_old_code,
              u.property_id, p.display_name AS property_name, u.name AS unit_name,
              t.first_name, t.last_name,
              nl.id AS next_lease_id, nl.start_date AS next_checkin, nl.unit_information AS lease_new_code,
              nt.first_name AS next_first, nt.last_name AS next_last,
              cn.id AS cn_id, cn.old_code, cn.new_code, cn.assigned_user_id, cn.notes,
              cn.gcal_event_id, cn.gcal_calendar_id,
              usr.first_name AS user_first, usr.last_name AS user_last, usr.google_calendar_id AS user_google_calendar_id,
              cc.id AS cc_id, cc.cleaning_date AS checkout_date
         FROM leasing l
         JOIN unit u ON l.unit_id = u.id
         JOIN property p ON u.property_id = p.id AND p.org_id = ?
         LEFT JOIN tenant t ON l.tenant_id = t.id
         LEFT JOIN leasing nl ON nl.unit_id = l.unit_id AND nl.deleted_at IS NULL
           AND nl.start_date = (SELECT MIN(nl2.start_date) FROM leasing nl2 WHERE nl2.unit_id = l.unit_id AND nl2.start_date > l.end_date AND nl2.deleted_at IS NULL)
         LEFT JOIN tenant nt ON nl.tenant_id = nt.id
         LEFT JOIN checkout_notes cn ON cn.lease_id = l.id AND cn.org_id = ?
         LEFT JOIN user usr ON cn.assigned_user_id = usr.id
         LEFT JOIN checkout_cleaning cc ON cc.lease_id = l.id AND cc.org_id = ?
        WHERE l.deleted_at IS NULL
          AND (
            (l.end_date >= ? AND l.end_date <= ?)
            OR (cc.cleaning_date IS NOT NULL AND cc.cleaning_date >= ? AND cc.cleaning_date <= ? AND ABS(DATEDIFF(l.end_date, cc.cleaning_date)) <= 14)
          )
        ORDER BY COALESCE(cc.cleaning_date, l.end_date) ASC, p.display_name ASC, u.name ASC`,
      [orgId, orgId, orgId, rangeStart, rangeEnd, rangeStart, rangeEnd]
    );

    // Auto-create checkout_notes rows so callers always receive a stable editable ID.
    for (const r of rows) {
      if (!r.cn_id) {
        const id = genId();
        await req.pool.execute(
          `INSERT INTO checkout_notes (id, org_id, lease_id, unit_id, property_id, old_code, new_code)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, orgId, r.lease_id, r.unit_id, r.property_id, r.lease_old_code || null, r.lease_new_code || null]
        );
        r.cn_id = id;
        r.old_code = r.lease_old_code || null;
        r.new_code = r.lease_new_code || null;
      }
    }

    const gcalConfigured = isGoogleCalendarConfigured();
    let items = rows.map((r) => formatCheckoutRow(r, gcalConfigured));

    if (property) {
      const needle = String(property).trim().toLowerCase();
      items = items.filter((i) => (i.property_name || '').toLowerCase().includes(needle));
    }
    if (unit) {
      const needle = String(unit).trim().toLowerCase();
      items = items.filter((i) => (i.unit_name || '').toLowerCase() === needle || (i.unit_name || '').toLowerCase().includes(needle));
    }
    if (staffFilter) {
      const needle = String(staffFilter).trim().toLowerCase();
      if (needle === 'unassigned') {
        items = items.filter((i) => !i.assigned_user_id);
      } else {
        items = items.filter(
          (i) => String(i.assigned_user_id || '') === needle || (i.assigned_user_name || '').toLowerCase().includes(needle)
        );
      }
    }

    items.sort((a, b) => {
      const da = a.effective_checkout_date || '';
      const db = b.effective_checkout_date || '';
      if (da !== db) return da.localeCompare(db);
      const pa = a.property_name || '';
      const pb = b.property_name || '';
      if (pa !== pb) return pa.localeCompare(pb);
      return (a.unit_name || '').localeCompare(b.unit_name || '');
    });

    const staff = await listActiveStaff(req.pool, orgId);
    res.json({
      code: 200,
      data: {
        range: { from: rangeStart, to: rangeEnd },
        items,
        staff,
      },
    });
  } catch (err) {
    console.error('[public/checkout-schedule GET] error:', err);
    res.status(500).json({ code: 500, message: 'Failed to load checkout schedule' });
  }
});

// Shared handler for PUT/PATCH /api/public/checkout-schedule/:id
// :id accepts either checkout_notes.id or lease_id.
async function handleUpdateCheckout(req, res) {
  try {
    const orgId = req.apiKey.orgId;
    const targetId = String(req.params.id || '').trim();
    if (!/^\d+$/.test(targetId)) {
      return res.status(400).json({ code: 400, message: 'Invalid checkout schedule or lease ID.' });
    }

    // Locate by checkout_notes.id first, then fall back to lease_id (auto-creating checkout_notes if needed).
    let [[existing]] = await req.pool.execute(
      `SELECT cn.id AS cn_id, cn.lease_id, cn.unit_id, cn.property_id,
              cn.gcal_event_id, cn.gcal_calendar_id,
              l.tenant_id, l.end_date AS lease_end
         FROM checkout_notes cn
         JOIN leasing l ON cn.lease_id = l.id
        WHERE cn.id = ? AND cn.org_id = ? AND l.deleted_at IS NULL
        LIMIT 1`,
      [targetId, orgId]
    );

    if (!existing) {
      const [[leaseRow]] = await req.pool.execute(
        `SELECT l.id AS lease_id, l.tenant_id, l.unit_id, l.end_date AS lease_end,
                l.unit_information AS lease_old_code,
                u.property_id,
                cn.id AS cn_id, cn.gcal_event_id, cn.gcal_calendar_id
           FROM leasing l
           JOIN unit u ON l.unit_id = u.id
           JOIN property p ON u.property_id = p.id AND p.org_id = ?
           LEFT JOIN checkout_notes cn ON cn.lease_id = l.id AND cn.org_id = ?
          WHERE l.id = ? AND l.deleted_at IS NULL
          LIMIT 1`,
        [orgId, orgId, targetId]
      );
      if (!leaseRow) {
        return res.status(404).json({ code: 404, message: 'Checkout schedule item not found.' });
      }
      let cnId = leaseRow.cn_id;
      if (!cnId) {
        cnId = genId();
        await req.pool.execute(
          `INSERT INTO checkout_notes (id, org_id, lease_id, unit_id, property_id, old_code)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [cnId, orgId, leaseRow.lease_id, leaseRow.unit_id, leaseRow.property_id, leaseRow.lease_old_code || null]
        );
      }
      existing = {
        cn_id: cnId,
        lease_id: leaseRow.lease_id,
        unit_id: leaseRow.unit_id,
        property_id: leaseRow.property_id,
        tenant_id: leaseRow.tenant_id,
        lease_end: leaseRow.lease_end,
        gcal_event_id: leaseRow.gcal_event_id || null,
        gcal_calendar_id: leaseRow.gcal_calendar_id || null,
      };
    }

    const body = req.body || {};
    const noteUpdates = [];
    const noteParams = [];

    if (body.old_code !== undefined) {
      noteUpdates.push('old_code = ?');
      noteParams.push(body.old_code ? String(body.old_code) : null);
    }
    if (body.new_code !== undefined) {
      noteUpdates.push('new_code = ?');
      noteParams.push(body.new_code ? String(body.new_code) : null);
    }
    if (body.notes !== undefined) {
      noteUpdates.push('notes = ?');
      noteParams.push(body.notes ? String(body.notes) : null);
    }

    if (body.assigned_user_id !== undefined || body.assigned_staff !== undefined) {
      const staffList = await listActiveStaff(req.pool, orgId);
      const resolvedStaff = resolveStaffInput(staffList, body.assigned_user_id, body.assigned_staff);
      if (resolvedStaff.error) {
        return res.status(400).json({ code: 400, message: resolvedStaff.error });
      }
      if (resolvedStaff.provided) {
        noteUpdates.push('assigned_user_id = ?');
        noteParams.push(resolvedStaff.userId);
      }
    }

    const rawCheckoutDate = body.checkout_date !== undefined ? body.checkout_date : body.cleaning_date;
    let dateUpdated = false;
    if (rawCheckoutDate !== undefined) {
      let nextDate = null;
      if (rawCheckoutDate !== null && String(rawCheckoutDate).trim() !== '') {
        const str = String(rawCheckoutDate).trim();
        if (!ISO_DATE_RE.test(str)) {
          return res.status(400).json({ code: 400, message: 'checkout_date must be YYYY-MM-DD (or null to reset to lease_end).' });
        }
        const leaseEndStr = normalizeDateOnly(existing.lease_end);
        if (leaseEndStr && Math.abs(diffCalendarDays(leaseEndStr, str)) > 14) {
          return res.status(400).json({
            code: 400,
            message: `checkout_date (${str}) must be within 14 days of lease_end (${leaseEndStr}). To extend or shorten the lease term, update the lease itself.`,
          });
        }
        nextDate = str;
      } else {
        nextDate = normalizeDateOnly(existing.lease_end);
      }

      const [[ccRow]] = await req.pool.execute(
        'SELECT id FROM checkout_cleaning WHERE lease_id = ? AND org_id = ? LIMIT 1',
        [existing.lease_id, orgId]
      );
      if (ccRow) {
        await req.pool.execute(
          'UPDATE checkout_cleaning SET cleaning_date = ? WHERE id = ? AND org_id = ?',
          [nextDate, ccRow.id, orgId]
        );
      } else {
        const ccId = genId();
        await req.pool.execute(
          `INSERT INTO checkout_cleaning (id, org_id, lease_id, tenant_id, property_id, unit_id, cleaning_date, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
          [ccId, orgId, existing.lease_id, existing.tenant_id, existing.property_id, existing.unit_id, nextDate]
        );
      }
      dateUpdated = true;
    }

    if (!noteUpdates.length && !dateUpdated) {
      return res.status(400).json({
        code: 400,
        message: 'Provide at least one field to update: checkout_date, assigned_user_id, assigned_staff, notes, old_code, or new_code.',
      });
    }

    if (noteUpdates.length) {
      noteUpdates.push('updated_at = NOW()');
      noteParams.push(existing.cn_id, orgId);
      await req.pool.execute(
        `UPDATE checkout_notes SET ${noteUpdates.join(', ')} WHERE id = ? AND org_id = ?`,
        noteParams
      );
    }

    const baseUrl = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const calResult = await syncCheckoutNoteToCalendar(req.pool, {
      noteId: existing.cn_id,
      orgId,
      prevEventId: existing.gcal_event_id || null,
      prevCalendarId: existing.gcal_calendar_id || null,
      scheduleUrl: `${baseUrl}/checkout-schedule`,
    }).catch((err) => {
      console.error('[public/checkout-schedule] calendar sync error:', err.message);
      return { synced: false, status: 'error' };
    });

    // Reload fresh record for response
    const [[fresh]] = await req.pool.execute(
      `SELECT l.id AS lease_id, l.tenant_id, l.unit_id, l.end_date AS lease_end,
              l.unit_information AS lease_old_code,
              u.property_id, p.display_name AS property_name, u.name AS unit_name,
              t.first_name, t.last_name,
              nl.id AS next_lease_id, nl.start_date AS next_checkin, nl.unit_information AS lease_new_code,
              nt.first_name AS next_first, nt.last_name AS next_last,
              cn.id AS cn_id, cn.old_code, cn.new_code, cn.assigned_user_id, cn.notes,
              cn.gcal_event_id, cn.gcal_calendar_id,
              usr.first_name AS user_first, usr.last_name AS user_last, usr.google_calendar_id AS user_google_calendar_id,
              cc.id AS cc_id, cc.cleaning_date AS checkout_date
         FROM checkout_notes cn
         JOIN leasing l ON cn.lease_id = l.id
         JOIN unit u ON cn.unit_id = u.id
         JOIN property p ON cn.property_id = p.id
         LEFT JOIN tenant t ON l.tenant_id = t.id
         LEFT JOIN leasing nl ON nl.unit_id = l.unit_id AND nl.deleted_at IS NULL
           AND nl.start_date = (SELECT MIN(nl2.start_date) FROM leasing nl2 WHERE nl2.unit_id = l.unit_id AND nl2.start_date > l.end_date AND nl2.deleted_at IS NULL)
         LEFT JOIN tenant nt ON nl.tenant_id = nt.id
         LEFT JOIN user usr ON cn.assigned_user_id = usr.id
         LEFT JOIN checkout_cleaning cc ON cc.lease_id = l.id AND cc.org_id = cn.org_id
        WHERE cn.id = ? AND cn.org_id = ?
        LIMIT 1`,
      [existing.cn_id, orgId]
    );

    res.json({
      code: 200,
      message: 'Checkout schedule updated',
      data: {
        item: fresh ? formatCheckoutRow(fresh, isGoogleCalendarConfigured()) : null,
        gcal_synced: calResult.synced,
        calendar_status: calResult.status,
      },
    });
  } catch (err) {
    console.error('[public/checkout-schedule UPDATE] error:', err);
    res.status(500).json({ code: 500, message: 'Failed to update checkout schedule' });
  }
}

router.put('/:id', handleUpdateCheckout);
router.patch('/:id', handleUpdateCheckout);

router.resolveStaffInput = resolveStaffInput;
module.exports = router;
