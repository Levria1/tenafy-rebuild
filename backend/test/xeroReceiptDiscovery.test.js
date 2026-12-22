const test = require('node:test');
const assert = require('node:assert/strict');
const { suggestions } = require('../src/services/xeroPaymentSlips');
const { discover } = require('../src/services/xeroReceiptDiscovery');

test('suggestions parses multiline Standard Chartered and HSBC receipts including English dates and Hko OCR typos', () => {
  const scbOcr = [
    'Summary',
    'Status',
    'Successfully transferred to the payee',
    'Receipt number',
    'HK2612200060994339',
    'Payee',
    'ACJ VENTURES LIMITED, 023896905838',
    'Amount',
    'HKD 7,732.00',
    'Date',
    'Sunday, 20 December 2026',
    'Description',
    'Rent unit 1a kowloon city & electric',
  ].join('\n');

  assert.deepEqual(suggestions(scbOcr), {
    currency: 'HKD',
    amount_minor: 773200,
    transfer_date: '2026-12-20',
    payer: null,
    transfer_reference: 'HK2612200060994339',
  });

  const hsbcOcr = [
    'Payment amount',
    '',
    'Hko 7,200.00',
    'Payment date',
    'Today, Monday 21 Dec 2026',
  ].join('\n');

  assert.equal(suggestions(hsbcOcr).currency, 'HKD');
  assert.equal(suggestions(hsbcOcr).amount_minor, 720000);
  assert.equal(suggestions(hsbcOcr).transfer_date, '2026-12-21');
});

test('discover falls back to tenant-name lookup on combined payments with empty invoice candidates', async () => {
  const executedSql = [];
  const fakePool = {
    async execute(sql, params) {
      executedSql.push({ sql, params });
      if (/FROM tenant t/i.test(sql)) {
        return [[{ id: '8497240191799296', email: 'rmaheswari@connect.ust.hk', secondary_email: null, phone: '+852 98623263' }]];
      }
      if (/FROM chat_session/i.test(sql)) {
        return [[]];
      }
      return [[]];
    },
  };

  const statement = {
    date: '2026-12-21',
    direction: 'received',
    currency: 'HKD',
    amount_minor: 773200,
    payee: '',
    reference: '261220',
    description: 'HC126C2062441489,/ORDP/MAHESWARI RHEAA /BREF/SCP129 /EREF/HK2612200060994339 /REMI/Rent unit 1a & electric',
  };

  const listCalls = [];
  const fakeJpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32)]);
  const res = await discover(fakePool, '8300127259922432', statement, [], {
    list: async (_org, opts) => {
      listCalls.push(opts);
      if (opts.senderPhone === '85298623263') {
        return {
          items: [{
            message_id: 'a5c4d371-6cf3-4b0a-a53b-49edc997a78c',
            attachment_id: 'a5c4d371-6cf3-4b0a-a53b-49edc997a78c',
            conversation_id: '4d30953b-9513-44e5-bc0c-7ca711d6b604',
            channel: 'whatsapp',
            type: 'image/jpeg',
            size: fakeJpeg.length,
            received_at: '2026-12-20T11:56:11.000Z',
            name: 'image.jpeg',
            sender_phone: '85298623263',
          }],
          truncated: false,
        };
      }
      return { items: [], truncated: false };
    },
    download: async () => ({
      file: { buffer: fakeJpeg, mimetype: 'image/jpeg', originalname: 'image.jpeg' },
    }),
    ocr: {
      extractText: async () => 'Receipt number\nHK2612200060994339\nAmount\nHKD 7,732.00\nDate\nSunday, 20 December 2026',
    },
  });

  assert.equal(res.status, 'complete');
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].conversation_id, '4d30953b-9513-44e5-bc0c-7ca711d6b604');
  assert.equal(res.items[0].amount_minor, 773200);
  assert.equal(res.items[0].reference_match, true);
  assert.ok(listCalls.some((c) => c.senderPhone === '85298623263'));
});
