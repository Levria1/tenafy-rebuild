const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeWriteScopes,
  isWritePermittedForKey,
} = require('../src/middleware/apiKeyAuth');
const { resolveStaffInput } = require('../src/routes/publicCheckoutSchedule');

test('normalizeWriteScopes parses JSON/CSV and filters out unknown scopes', () => {
  assert.deepEqual(normalizeWriteScopes('["checkout_schedule"]'), ['checkout_schedule']);
  assert.deepEqual(normalizeWriteScopes(['CHECKOUT_SCHEDULE', 'unknown_scope', 'checkout_schedule']), ['checkout_schedule']);
  assert.deepEqual(normalizeWriteScopes('checkout_schedule, admin'), ['checkout_schedule']);
  assert.deepEqual(normalizeWriteScopes(null), []);
  assert.deepEqual(normalizeWriteScopes(''), []);
});

test('isWritePermittedForKey enforces checkout_schedule write scope while allowing view-only everywhere else', () => {
  const scopedKey = { readOnly: true, writeScopes: ['checkout_schedule'] };
  const pureReadOnly = { readOnly: true, writeScopes: [] };
  const fullKey = { readOnly: false, writeScopes: [] };

  // Scoped key: view allowed everywhere
  assert.equal(isWritePermittedForKey({ method: 'GET', path: '/units/available' }, scopedKey), true);
  assert.equal(isWritePermittedForKey({ method: 'GET', path: '/properties' }, scopedKey), true);
  assert.equal(isWritePermittedForKey({ method: 'GET', path: '/checkout-schedule' }, scopedKey), true);
  assert.equal(isWritePermittedForKey({ method: 'POST', path: '/units/resolve' }, scopedKey), true);

  // Scoped key: edit allowed ONLY on /checkout-schedule/*
  assert.equal(isWritePermittedForKey({ method: 'PUT', path: '/checkout-schedule/123456' }, scopedKey), true);
  assert.equal(isWritePermittedForKey({ method: 'PATCH', path: '/checkout-schedule/123456/' }, scopedKey), true);

  // Scoped key: writes blocked on all other routes (and prefix tricks + DELETE)
  assert.equal(isWritePermittedForKey({ method: 'POST', path: '/posting-plan/mark' }, scopedKey), false);
  assert.equal(isWritePermittedForKey({ method: 'POST', path: '/inquiries' }, scopedKey), false);
  assert.equal(isWritePermittedForKey({ method: 'PUT', path: '/viewings/999' }, scopedKey), false);
  assert.equal(isWritePermittedForKey({ method: 'DELETE', path: '/checkout-schedule/123456' }, scopedKey), false);
  assert.equal(isWritePermittedForKey({ method: 'PUT', path: '/checkout-schedule-other/123' }, scopedKey), false);

  // Pure read-only key: blocked on checkout-schedule writes
  assert.equal(isWritePermittedForKey({ method: 'GET', path: '/checkout-schedule' }, pureReadOnly), true);
  assert.equal(isWritePermittedForKey({ method: 'PUT', path: '/checkout-schedule/123456' }, pureReadOnly), false);

  // Full key: allowed everywhere
  assert.equal(isWritePermittedForKey({ method: 'POST', path: '/posting-plan/mark' }, fullKey), true);
  assert.equal(isWritePermittedForKey({ method: 'PUT', path: '/checkout-schedule/123456' }, fullKey), true);
});

test('resolveStaffInput resolves exact/partial staff names, IDs, and unassignment cleanly', () => {
  const staff = [
    { id: '101', name: 'Dennis Chan', has_calendar: true },
    { id: '102', name: 'CL', has_calendar: true },
    { id: '103', name: 'Alex Chen', has_calendar: false },
  ];

  assert.deepEqual(resolveStaffInput(staff, undefined, 'CL'), { provided: true, userId: '102' });
  assert.deepEqual(resolveStaffInput(staff, undefined, 'dennis'), { provided: true, userId: '101' });
  assert.deepEqual(resolveStaffInput(staff, '102', undefined), { provided: true, userId: '102' });
  assert.deepEqual(resolveStaffInput(staff, undefined, 'unassigned'), { provided: true, userId: null });
  assert.deepEqual(resolveStaffInput(staff, null, undefined), { provided: true, userId: null });
  assert.deepEqual(resolveStaffInput(staff, undefined, undefined), { provided: false });
  assert.match(resolveStaffInput(staff, undefined, 'Ghost').error, /No active staff matched/);
  assert.match(resolveStaffInput(staff, '999', undefined).error, /Unknown active staff/);
});
