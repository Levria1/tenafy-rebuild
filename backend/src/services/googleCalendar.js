/**
 * Google Calendar integration for viewing bookings.
 *
 * Each staff member has their own Google Calendar (stored in user.google_calendar_id).
 * The system pushes confirmed viewings to the assigned employee's calendar, so
 * each person sees only their own bookings. They cross-subscribe (read access)
 * to each other's calendars to see the full team schedule side-by-side,
 * colour-coded by calendar.
 *
 * Auth uses a single service account (GOOGLE_SERVICE_ACCOUNT_KEY) that has
 * "Make changes to events" permission on every staff calendar.
 *
 * Gracefully skips all operations when GOOGLE_SERVICE_ACCOUNT_KEY is not
 * configured or when the target calendarId is missing.
 */

const { google } = require('googleapis');
const config = require('../config');

let _client = null;

function getClient() {
  if (_client) return _client;
  if (!config.googleServiceAccountKey) return null;

  try {
    const credentials = typeof config.googleServiceAccountKey === 'string'
      ? JSON.parse(config.googleServiceAccountKey)
      : config.googleServiceAccountKey;

    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });

    _client = google.calendar({ version: 'v3', auth });
    return _client;
  } catch (err) {
    console.error('[googleCalendar] init failed:', err.message);
    return null;
  }
}

function buildViewingEvent({ booking, unit, property, employee }, { tentative = false } = {}) {
  const start = new Date(booking.proposed_datetime);
  const end = new Date(start.getTime() + (booking.duration_minutes || 30) * 60 * 1000);

  const location = [property.street_address, property.city, property.state]
    .filter(Boolean).join(', ');

  const description = [
    `Viewer:  ${booking.viewer_name}`,
    `Email:   ${booking.viewer_email}`,
    booking.viewer_phone   ? `Phone:   ${booking.viewer_phone}`   : null,
    booking.viewer_message ? `Message: ${booking.viewer_message}` : null,
    `\nHost: ${employee.name}`,
    tentative ? '\nPending hold: this slot is not yet confirmed and may move or disappear.' : null,
  ].filter(Boolean).join('\n');

  const event = {
    summary: tentative
      ? `Viewing (pending): ${unit.name} @ ${property.name}`
      : `Viewing: ${unit.name} @ ${property.name}`,
    location,
    description,
    start: { dateTime: start.toISOString() },
    end:   { dateTime: end.toISOString() },
  };

  if (tentative) {
    event.status = 'tentative';
    // Transparent holds stay visible but do not appear in free/busy, avoiding
    // a relay negotiation blocking its own auto-confirm availability check.
    event.transparency = 'transparent';
  }

  return event;
}

/**
 * Create a viewing event on the employee's calendar.
 * Returns the Google Calendar event ID string, or null on failure/skip.
 */
async function createViewingEvent({ calendarId, booking, unit, property, employee }, { tentative = false } = {}) {
  const cal = getClient();
  if (!cal || !calendarId) return null;

  try {
    const event = buildViewingEvent({ booking, unit, property, employee }, { tentative });

    const res = await cal.events.insert({
      calendarId,
      resource: event,
      sendUpdates: 'none',
    });

    return res.data.id || null;
  } catch (err) {
    console.error('[googleCalendar] createViewingEvent failed:', err.message);
    return null;
  }
}

/**
 * Patch an existing viewing event's timing and display fields.
 * Returns true on success, false on failure/skip.
 */
async function updateViewingEvent({ calendarId, gcalEventId, booking, unit, property, employee }, { tentative = false } = {}) {
  const cal = getClient();
  if (!cal || !calendarId || !gcalEventId) return false;

  try {
    const event = buildViewingEvent({ booking, unit, property, employee }, { tentative });
    await cal.events.patch({
      calendarId,
      eventId: gcalEventId,
      resource: event,
      sendUpdates: 'none',
    });
    return true;
  } catch (err) {
    if ([404, 410].includes(err.code) || [404, 410].includes(err.status)) return false;
    console.error('[googleCalendar] updateViewingEvent failed:', err.message);
    return false;
  }
}

/**
 * Delete a viewing event from the employee's calendar.
 * Safe to call even if the event was already deleted (410 is swallowed).
 */
async function deleteViewingEvent({ calendarId, gcalEventId }) {
  const cal = getClient();
  if (!cal || !calendarId || !gcalEventId) return;

  try {
    await cal.events.delete({
      calendarId,
      eventId: gcalEventId,
      sendUpdates: 'none',
    });
  } catch (err) {
    if (err.code !== 410 && err.status !== 410) {
      console.error('[googleCalendar] deleteViewingEvent failed:', err.message);
    }
  }
}

/**
 * Query a calendar's busy intervals between timeMin and timeMax (ISO strings).
 * Used to check whether the assigned staff member is actually free before
 * offering a viewing slot.
 *
 * Returns an array of { start: Date, end: Date } busy windows.
 * Returns [] (treated as "no calendar info → don't block") when Google isn't
 * configured, the calendarId is missing, or the query fails — so callers
 * gracefully fall back to the Tenafy-only conflict check.
 */
async function getFreeBusy({ calendarId, timeMin, timeMax }) {
  const cal = getClient();
  if (!cal || !calendarId) return [];

  try {
    const res = await cal.freebusy.query({
      resource: {
        timeMin: new Date(timeMin).toISOString(),
        timeMax: new Date(timeMax).toISOString(),
        items: [{ id: calendarId }],
      },
    });
    const cals = res.data.calendars || {};
    const entry = cals[calendarId] || Object.values(cals)[0] || {};
    if (entry.errors && entry.errors.length) {
      console.error(`[googleCalendar] freebusy errors for ${calendarId}:`, JSON.stringify(entry.errors));
      return [];
    }
    return (entry.busy || []).map(b => ({ start: new Date(b.start), end: new Date(b.end) }));
  } catch (err) {
    console.error('[googleCalendar] getFreeBusy failed:', err.message);
    return [];
  }
}

function isGoogleCalendarConfigured() {
  return Boolean(config.googleServiceAccountKey && String(config.googleServiceAccountKey).trim());
}

function addOneCalendarDay(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim().slice(0, 10));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return d.toISOString().slice(0, 10);
}

function buildCheckoutEvent({
  propertyName,
  unitName,
  eventDate,
  leaseEnd,
  checkoutDate,
  nextCheckin,
  tenantName,
  nextTenantName,
  oldCode,
  newCode,
  notes,
  assignedName,
  location,
  scheduleUrl,
}) {
  const startDay = String(eventDate || checkoutDate || leaseEnd || '').trim().slice(0, 10);
  const endDay = addOneCalendarDay(startDay);
  if (!endDay) return null;

  const titleUnit = [propertyName, unitName].filter(Boolean).join(' ');
  const summary = tenantName
    ? `Checkout: ${titleUnit} (${tenantName})`
    : `Checkout: ${titleUnit}`;

  const description = [
    tenantName ? `Tenant:        ${tenantName}` : null,
    leaseEnd ? `Lease End:     ${String(leaseEnd).slice(0, 10)}` : null,
    checkoutDate ? `Check Out:     ${String(checkoutDate).slice(0, 10)}` : null,
    nextCheckin
      ? `Next Check-In: ${String(nextCheckin).slice(0, 10)}${nextTenantName ? ` (${nextTenantName})` : ''}`
      : null,
    oldCode ? `\nOld Code:\n${oldCode}` : null,
    newCode ? `\nNew Code:\n${newCode}` : null,
    notes ? `\nNotes:\n${notes}` : null,
    assignedName ? `\nAssigned To: ${assignedName}` : null,
    scheduleUrl ? `\nOpen in Tenafy: ${scheduleUrl}` : null,
  ].filter(Boolean).join('\n');

  return {
    summary,
    ...(location ? { location } : {}),
    description,
    start: { date: startDay },
    end: { date: endDay },
    // Transparent all-day event so checkout reminders never block viewing slots.
    transparency: 'transparent',
  };
}

async function createCheckoutEvent({ calendarId, checkout }) {
  const cal = getClient();
  if (!cal || !calendarId) return null;
  const event = buildCheckoutEvent(checkout);
  if (!event) return null;
  try {
    const res = await cal.events.insert({
      calendarId,
      resource: event,
      sendUpdates: 'none',
    });
    return res.data.id || null;
  } catch (err) {
    console.error('[googleCalendar] createCheckoutEvent failed:', err.message);
    return null;
  }
}

async function updateCheckoutEvent({ calendarId, gcalEventId, checkout }) {
  const cal = getClient();
  if (!cal || !calendarId || !gcalEventId) return false;
  const event = buildCheckoutEvent(checkout);
  if (!event) return false;
  try {
    await cal.events.patch({
      calendarId,
      eventId: gcalEventId,
      resource: event,
      sendUpdates: 'none',
    });
    return true;
  } catch (err) {
    if ([404, 410].includes(err.code) || [404, 410].includes(err.status)) return false;
    console.error('[googleCalendar] updateCheckoutEvent failed:', err.message);
    return false;
  }
}

async function deleteCheckoutEvent({ calendarId, gcalEventId }) {
  return deleteViewingEvent({ calendarId, gcalEventId });
}

module.exports = {
  createViewingEvent,
  updateViewingEvent,
  deleteViewingEvent,
  getFreeBusy,
  isGoogleCalendarConfigured,
  buildCheckoutEvent,
  createCheckoutEvent,
  updateCheckoutEvent,
  deleteCheckoutEvent,
};
