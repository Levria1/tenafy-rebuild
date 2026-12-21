const STALE_CHECKOUT_DIFF_DAYS = 14;

function normalizeDateOnly(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return null;
}

function diffCalendarDays(dateA, dateB) {
  const a = normalizeDateOnly(dateA);
  const b = normalizeDateOnly(dateB);
  if (!a || !b) return null;
  const msA = Date.parse(`${a}T00:00:00Z`);
  const msB = Date.parse(`${b}T00:00:00Z`);
  return Math.round((msA - msB) / 86400000);
}

/**
 * Resolve the effective checkout date for a lease.
 *
 * A checkout_cleaning.cleaning_date is normally equal to lease_end (auto-created
 * when the lease was created) or within a few days of it (e.g. intentional early
 * checkout). If a lease was extended or shortened without syncing checkout_cleaning,
 * cleaning_date can be weeks/months off from lease_end. Any cleaning_date more than
 * STALE_CHECKOUT_DIFF_DAYS away from lease_end is treated as stale and ignored in
 * favor of lease_end.
 */
function resolveEffectiveCheckoutDate(leaseEnd, cleaningDate, maxDiffDays = STALE_CHECKOUT_DIFF_DAYS) {
  const endStr = normalizeDateOnly(leaseEnd);
  const cleanStr = normalizeDateOnly(cleaningDate);

  if (!cleanStr) {
    return { effectiveDate: endStr, checkoutDate: null, isStale: false };
  }
  if (!endStr) {
    return { effectiveDate: cleanStr, checkoutDate: cleanStr, isStale: false };
  }

  const diff = Math.abs(diffCalendarDays(endStr, cleanStr));
  if (diff > maxDiffDays) {
    return { effectiveDate: endStr, checkoutDate: null, isStale: true };
  }
  return { effectiveDate: cleanStr, checkoutDate: cleanStr, isStale: false };
}

/**
 * Keep pending checkout_cleaning.cleaning_date in sync when a lease's end_date
 * changes (extension, edit, early move-out, or move-out undo).
 *
 * Preserves intentional staff overrides (cleaning_date manually moved within
 * STALE_CHECKOUT_DIFF_DAYS of the new end_date) while updating rows that were
 * untouched, matched the old end_date, had NULL cleaning_date, or are now stale.
 */
async function syncCheckoutCleaningEndDate(executor, { leaseId, orgId, oldEndDate, newEndDate }) {
  const newEndStr = normalizeDateOnly(newEndDate);
  if (!leaseId || !newEndStr) return { updated: 0 };

  const oldEndStr = normalizeDateOnly(oldEndDate);
  if (oldEndStr && oldEndStr === newEndStr) return { updated: 0 };

  const params = [newEndStr, leaseId];
  let orgClause = '';
  if (orgId != null) {
    orgClause = ' AND org_id = ?';
    params.push(orgId);
  }

  let matchClause = 'cleaning_date IS NULL OR created_at = updated_at OR ABS(DATEDIFF(?, cleaning_date)) > ?';
  params.push(newEndStr, STALE_CHECKOUT_DIFF_DAYS);
  if (oldEndStr) {
    matchClause = `cleaning_date = ? OR ${matchClause}`;
    params.splice(params.length - 2, 0, oldEndStr);
  }

  const [result] = await executor.execute(
    `UPDATE checkout_cleaning
        SET cleaning_date = ?
      WHERE lease_id = ?${orgClause}
        AND status = 0
        AND (${matchClause})`,
    params
  );
  return { updated: Number(result?.affectedRows || 0) };
}

module.exports = {
  STALE_CHECKOUT_DIFF_DAYS,
  normalizeDateOnly,
  diffCalendarDays,
  resolveEffectiveCheckoutDate,
  syncCheckoutCleaningEndDate,
};
