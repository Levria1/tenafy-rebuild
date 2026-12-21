const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCheckoutEvent } = require('../src/services/googleCalendar');

test('buildCheckoutEvent creates a transparent all-day Google Calendar event with door codes and tenant details', () => {
  const event = buildCheckoutEvent({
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

  assert.equal(event.summary, 'Checkout: Fuk Lo Tsun 1F (Lam Minh Khoi)');
  assert.deepEqual(event.start, { date: '2026-12-22' });
  assert.deepEqual(event.end, { date: '2026-12-23' });
  assert.equal(event.transparency, 'transparent');
  assert.equal(event.location, '12 Fuk Lo Tsun Rd, Hong Kong');
  assert.match(event.description, /551221/);
  assert.match(event.description, /770449/);
  assert.match(event.description, /Next Check-In: 2026-12-28 \(Alex Chen\)/);
  assert.match(event.description, /Check keys on desk/);
  assert.match(event.description, /platform\.tenafy\.com\/checkout-schedule/);
});

test('buildCheckoutEvent rolls across month/year boundaries cleanly and returns null without a date', () => {
  const nye = buildCheckoutEvent({
    propertyName: 'Mercer',
    unitName: '3B',
    eventDate: '2026-12-31',
  });
  assert.deepEqual(nye.start, { date: '2026-12-31' });
  assert.deepEqual(nye.end, { date: '2027-01-01' });
  assert.equal(buildCheckoutEvent({ propertyName: 'Mercer', unitName: '3B' }), null);
});
