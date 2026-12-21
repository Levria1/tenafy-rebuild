const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCheckoutEvent, isDuplicateCheckoutEvent } = require('../src/services/googleCalendar');

test('buildCheckoutEvent defaults to 9:00 AM - 9:30 AM HKT transparent event with door codes and metadata', () => {
  const event = buildCheckoutEvent({
    leaseId: '123456',
    propertyName: 'Fuk Lo Tsun',
    unitName: '1F',
    eventDate: '2026-12-22',
    leaseEnd: '2026-12-22',
    checkoutDate: '2026-12-22',
    nextCheckin: '2026-12-28',
    tenantName: 'Lam Minh Khoi',
    nextTenantName: 'Alex Chen',
    oldCode: 'FLT Unit 1F door code: 551221 + Key sign',
    newCode: 'FLT Unit 1F door code: 770449 + keysign',
    notes: 'Check keys on desk',
    assignedName: 'Dennis',
    location: '12 Fuk Lo Tsun Rd, Hong Kong',
    scheduleUrl: 'https://platform.tenafy.com/checkout-schedule',
  });

  assert.equal(event.summary, 'Fuk Lo Tsun 1F — Checkout (Lam Minh Khoi)');
  assert.deepEqual(event.start, { dateTime: '2026-12-22T09:00:00+08:00', timeZone: 'Asia/Hong_Kong' });
  assert.deepEqual(event.end, { dateTime: '2026-12-22T09:30:00+08:00', timeZone: 'Asia/Hong_Kong' });
  assert.equal(event.transparency, 'transparent');
  assert.equal(event.extendedProperties.private.tenafyLeaseId, '123456');
  assert.equal(event.extendedProperties.private.tenafyTenantKey, 'lam minh khoi');
  assert.match(event.description, /551221/);
  assert.match(event.description, /770449/);
  assert.match(event.description, /Next Check-In: 2026-12-28 \(Alex Chen\)/);
  assert.match(event.description, /Check keys on desk/);
  assert.match(event.description, /platform\.tenafy\.com\/checkout-schedule/);
  assert.equal(buildCheckoutEvent({ propertyName: 'Mercer', unitName: '3B' }), null);
});

test('isDuplicateCheckoutEvent prevents duplicating the same person or unit while allowing multiple different checkouts at 9am', () => {
  const checkout = {
    leaseId: '999',
    propertyName: 'Fuk Lo Tsun',
    unitName: '3D',
    tenantName: 'Hiu Fai Yeung',
  };

  // Matches an existing legacy Google Sheet event with abbreviation "FLT 3D — Checkout"
  assert.equal(isDuplicateCheckoutEvent({ summary: 'FLT 3D — Checkout' }, checkout), true);
  // Matches an existing checkout for the exact same person even if unit wording differs
  assert.equal(isDuplicateCheckoutEvent({ summary: 'Checkout: Hiu Fai Yeung' }, checkout), true);
  // Matches by private tenafyLeaseId
  assert.equal(isDuplicateCheckoutEvent({
    summary: 'Checkout',
    extendedProperties: { private: { tenafyType: 'checkout', tenafyLeaseId: '999' } },
  }, checkout), true);
  // Does NOT collide with a DIFFERENT person/unit checking out at 9:00 AM on the same day!
  assert.equal(isDuplicateCheckoutEvent({
    summary: 'FLT 1F — Checkout (Lam Minh Khoi)',
    extendedProperties: { private: { tenafyType: 'checkout', tenafyLeaseId: '888', tenafyTenantKey: 'lam minh khoi' } },
  }, checkout), false);
  // Does NOT collide with a viewing event for the same unit
  assert.equal(isDuplicateCheckoutEvent({ summary: 'FLT 3D — Viewing (Alex)' }, checkout), false);
});
