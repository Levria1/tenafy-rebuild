const test = require('node:test');
const assert = require('node:assert/strict');
const { suggestions } = require('../src/services/xeroPaymentSlips');
const { discover, discoverByBankReference, discoverCombinedByReceipt, statementReferenceTokens } = require('../src/services/xeroReceiptDiscovery');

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

test('discover finds receipts sent from secondary_phone and additional tenant details on the lease', async () => {
  const fakeJpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32, 0x22)]);
  const fakePool = {
    async execute(sql, params) {
      if (/FROM invoice i/i.test(sql)) {
        return [[{
          id: '1001',
          email: 'primary@example.com',
          secondary_email: null,
          phone: '+852 9111 1111',
          secondary_phone: '+852 9222 2222',
          leasing_id: '5001',
        }]];
      }
      if (/FROM tenant t/i.test(sql) && /leasing_additional_tenant/i.test(sql)) {
        return [[
          {
            id: '1001',
            email: 'primary@example.com',
            secondary_email: null,
            phone: '+852 9111 1111',
            secondary_phone: '+852 9222 2222',
          },
          {
            id: '1002',
            email: 'roommate@example.com',
            secondary_email: 'roommate2@example.com',
            phone: '9555 5555',
            secondary_phone: '+852 9666 6666',
          },
        ]];
      }
      if (/FROM leasing l/i.test(sql)) {
        return [[{
          id: '5001',
          tenant_id: '1001',
          contact_phone: '9333 3333 / +852 9444 4444',
        }]];
      }
      if (/FROM chat_session/i.test(sql)) {
        assert.ok(params.includes('1001'));
        assert.ok(params.includes('1002'));
        return [[{ external_conversation_id: '11111111-2222-3333-4444-555555555555' }]];
      }
      return [[]];
    },
  };

  const statement = {
    date: '2026-12-21',
    direction: 'received',
    currency: 'HKD',
    amount_minor: 118000,
    payee: '',
    reference: 'HC99999999',
    description: 'HC99999999,/ORDP/PRIMARY TENANT',
  };
  const leads = [{ kind: 'invoice', id: '9001', match_basis: 'name' }];

  // Case 1: receipt sent from additional tenant's secondary_phone
  const listCalls1 = [];
  const res1 = await discover(fakePool, '8300127259922432', statement, leads, {
    list: async (_org, opts) => {
      listCalls1.push(opts);
      if (opts.senderPhone === '85296666666') {
        return {
          items: [{
            message_id: 'msg-add-phone',
            attachment_id: 'att-1',
            conversation_id: 'aaaa1111-2222-3333-4444-555555555555',
            channel: 'whatsapp',
            type: 'image/jpeg',
            size: fakeJpeg.length,
            received_at: '2026-12-21T08:00:00.000Z',
            name: 'slip.jpg',
            sender_phone: '85296666666',
          }],
          truncated: false,
        };
      }
      return { items: [], truncated: false };
    },
    download: async () => ({
      file: { buffer: fakeJpeg, mimetype: 'image/jpeg', originalname: 'slip.jpg' },
    }),
    ocr: {
      extractText: async () => 'Receipt number\nHC99999999\nAmount\nHKD 1,180.00\nDate\nMonday, 21 December 2026',
    },
  });

  assert.equal(res1.items.length, 1);
  assert.equal(res1.items[0].message_id, 'msg-add-phone');
  assert.equal(res1.items[0].amount_minor, 118000);
  // Confirm primary secondary_phone, lease contact_phone, and additional tenant contacts were queried
  const queriedPhones = listCalls1.map((c) => c.senderPhone).filter(Boolean);
  const queriedEmails = listCalls1.map((c) => c.senderEmail).filter(Boolean);
  assert.ok(queriedEmails.includes('primary@example.com'));
  assert.ok(queriedEmails.includes('roommate@example.com'));
  assert.ok(queriedPhones.includes('85291111111'));
  assert.ok(queriedPhones.includes('85292222222'));
  assert.ok(queriedPhones.includes('85295555555'));
  assert.ok(queriedPhones.includes('85296666666'));
  assert.ok(listCalls1.some((c) => c.conversationId === '11111111-2222-3333-4444-555555555555'));

  // Case 2: receipt sent from primary tenant's secondary_phone
  const res2 = await discover(fakePool, '8300127259922432', statement, leads, {
    list: async (_org, opts) => {
      if (opts.senderPhone === '85292222222') {
        return {
          items: [{
            message_id: 'msg-sec-phone',
            attachment_id: 'att-2',
            conversation_id: 'bbbb1111-2222-3333-4444-555555555555',
            channel: 'whatsapp',
            type: 'image/jpeg',
            size: fakeJpeg.length,
            received_at: '2026-12-21T09:00:00.000Z',
            name: 'slip2.jpg',
            sender_phone: '85292222222',
          }],
          truncated: false,
        };
      }
      return { items: [], truncated: false };
    },
    download: async () => ({
      file: { buffer: fakeJpeg, mimetype: 'image/jpeg', originalname: 'slip2.jpg' },
    }),
    ocr: {
      extractText: async () => 'Receipt number\nHC99999999\nAmount\nHKD 1,180.00\nDate\nMonday, 21 December 2026',
    },
  });

  assert.equal(res2.items.length, 1);
  assert.equal(res2.items[0].message_id, 'msg-sec-phone');
});

test('suggestions parses Traditional Chinese HSBC transfer slips and discoverByBankReference matches third-party payer to open Tenafy invoice', async () => {
  const hsbcChineseOcr = [
    '滙豐轉賬',
    '港元結單儲蓄',
    '支賬戶口',
    '579-469XXX-XXX',
    'TANE RESID**** L*',
    '**',
    '入賬戶口',
    '金額',
    '轉賬日期',
    '備註',
    '004 - 滙豐',
    '741-084602-001',
    '1,180.00 HKD',
    '2026年12月21日',
    'Polar 2B Dec24-26',
    '參考編號',
    'NC2194458774',
    '2026年12月21日',
    '日期及時間',
    '11:37香港時間',
  ].join('\n');

  assert.deepEqual(suggestions(hsbcChineseOcr), {
    currency: 'HKD',
    amount_minor: 118000,
    transfer_date: '2026-12-21',
    payer: null,
    transfer_reference: 'NC2194458774',
  });

  const statement = {
    date: '2026-12-21',
    direction: 'received',
    currency: 'HKD',
    amount_minor: 118000,
    payee: 'HO PUI KI ANGEL',
    reference: '',
    description: 'NC2194458774(21DEC26)',
  };
  assert.ok(statementReferenceTokens(statement).has('nc2194458774'));

  const fakeJpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32, 0x33)]);
  const fakePool = {
    async execute(sql) {
      if (/FROM leasing l/i.test(sql) && !/FROM tenant/i.test(sql)) return [[]];
      if (/FROM chat_session/i.test(sql)) return [[]];
      return [[]];
    },
  };
  const openInvoices = [
    {
      id: '1795572001217875200',
      invoice_code: 'TRIV35994',
      tenant_id: '1792384295597755600',
      leasing_id: '1792384620414639600',
      first_name: 'Wing Hang',
      last_name: 'Ma',
      phone: '+852 9791 6678',
      secondary_phone: null,
      email: 'angelho0729@gmail.com',
      secondary_email: null,
    },
    {
      id: '999999999999',
      invoice_code: 'TRIV99999',
      tenant_id: '888888888888',
      leasing_id: '777777777777',
      first_name: 'Other',
      last_name: 'Tenant',
      phone: '+852 9000 0000',
      secondary_phone: null,
      email: 'other@example.com',
      secondary_email: null,
    },
  ];

  const matched = await discoverByBankReference(fakePool, '8300127259922432', statement, openInvoices, {
    bypassCache: true,
    list: async (_org, opts) => {
      if (opts.senderPhone === '85297916678') {
        return {
          items: [{
            message_id: '2d9699e2-c913-4706-9f5a-0c7e7bd439ec',
            attachment_id: '2d9699e2-c913-4706-9f5a-0c7e7bd439ec',
            conversation_id: 'd02348c6-70f6-4f22-b30a-587fc076bc6a',
            channel: 'whatsapp',
            type: 'image/jpeg',
            size: fakeJpeg.length,
            received_at: '2026-12-21T03:37:30.000Z',
            name: 'image.jpeg',
            sender_phone: '85297916678',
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
      extractText: async () => hsbcChineseOcr,
    },
  });

  assert.deepEqual(matched.matched_invoice_ids, ['1795572001217875200']);
  assert.equal(matched.receipt.message_id, '2d9699e2-c913-4706-9f5a-0c7e7bd439ec');
  assert.equal(matched.receipt.reference_match, true);
  assert.equal(matched.receipt.transfer_reference, 'NC2194458774');
});

test('suggestions parses HSBC ATM Customer Advice slip and discoverCombinedByReceipt links anonymous ATM transfer to 2+ open invoices', async () => {
  const atmOcr = [
    'HSBC',
    'Customer Advice',
    'Account No:',
    'Date and time:',
    'Transaction:',
    'Transfer to:',
    '819-513***-292',
    '21 Dec 2026 15:48',
    'Transfer',
    '741-084602-001',
    'Account name:',
    'T**E RESI****E L*D',
    'Amount:',
    'HKD16,020.00',
    'Status:',
    'Accepted',
    'Reference:',
    '5FA5',
  ].join('\n');

  assert.deepEqual(suggestions(atmOcr), {
    currency: 'HKD',
    amount_minor: 1602000,
    transfer_date: '2026-12-21',
    payer: null,
    transfer_reference: null,
  });

  const statement = {
    date: '2026-12-21',
    direction: 'received',
    currency: 'HKD',
    amount_minor: 1602000,
    payee: '',
    reference: '',
    description: 'ATM TRANSFER (21DEC26)',
  };
  const fakeJpeg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32, 0x44)]);
  const fakePool = {
    async execute() { return [[]]; },
  };
  const groups = [
    {
      tenant_id: '1793328816080784600',
      contact: {
        id: '1793328816080784600',
        first_name: 'Aoife',
        last_name: 'Kelly',
        phone: '+852 5429 8350',
        secondary_phone: null,
        email: 'aoifekellympa@live.ie',
        secondary_email: null,
      },
      leaseIds: ['111'],
      invoices: [
        { id: '1', invoice_code: 'TRIV36043', outstanding_minor: 1600000 },
        { id: '2', invoice_code: 'TRIV36132', outstanding_minor: 2000 },
      ],
    },
    {
      tenant_id: '999999',
      contact: {
        id: '999999',
        first_name: 'Someone',
        last_name: 'Else',
        phone: '+852 9000 0001',
        secondary_phone: null,
        email: 'someone@example.com',
        secondary_email: null,
      },
      leaseIds: ['222'],
      invoices: [
        { id: '3', invoice_code: 'TRIV11111', outstanding_minor: 1600000 },
        { id: '4', invoice_code: 'TRIV22222', outstanding_minor: 2000 },
      ],
    },
  ];

  const res = await discoverCombinedByReceipt(fakePool, '8300127259922432', statement, groups, null, {
    bypassCache: true,
    list: async (_org, opts) => {
      if (opts.senderPhone === '85254298350') {
        return {
          items: [{
            message_id: '3710e4ad-d625-4e6b-8adb-53d2b4fa33eb',
            attachment_id: '3710e4ad-d625-4e6b-8adb-53d2b4fa33eb',
            conversation_id: '33a9fdd0-4a27-405e-8c42-209503a33a54',
            channel: 'whatsapp',
            type: 'image/jpeg',
            size: fakeJpeg.length,
            received_at: '2026-12-21T07:51:36.000Z',
            name: 'atm.jpeg',
            sender_phone: '85254298350',
          }],
          truncated: false,
        };
      }
      return { items: [], truncated: false };
    },
    download: async () => ({
      file: { buffer: fakeJpeg, mimetype: 'image/jpeg', originalname: 'atm.jpeg' },
    }),
    ocr: {
      extractText: async () => atmOcr,
    },
  });

  assert.equal(res.matched_group.tenant_id, '1793328816080784600');
  assert.equal(res.receipt.message_id, '3710e4ad-d625-4e6b-8adb-53d2b4fa33eb');
  assert.equal(res.receipt.amount_minor, 1602000);
});

test('suggestions parses Hang Seng inline date, HSBC One Transfer date Now, and French Revolut PDF slips', () => {
  const hangSengOcr = [
    'Hang Seng Personal Banking',
    'HKD6,500.00 has been successfully transferred to account /',
    'Proxy ID 741084XXX001 on 2026-12-21 16:02.',
    'Transaction completed',
    'Reference number: NC2195610042',
  ].join('\n');
  assert.deepEqual(suggestions(hangSengOcr), {
    currency: 'HKD',
    amount_minor: 650000,
    transfer_date: '2026-12-21',
    payer: null,
    transfer_reference: 'NC2195610042',
  });

  const hsbcNowOcr = [
    'Confirmation',
    'From',
    'To',
    'Amount',
    'Fees',
    'Transfer date',
    'Remarks',
    'HSBC One HKD Savings',
    'TANE RESIDENCE LIMITED',
    '15,500.00 HKD',
    'Waived',
    'Now',
    'Burcu M 7C Sheung Wan',
  ].join('\n');
  assert.deepEqual(suggestions(hsbcNowOcr), {
    currency: 'HKD',
    amount_minor: 1550000,
    transfer_date_now: true,
    transfer_date: null,
    payer: null,
    transfer_reference: null,
  });

  const revolutFrenchOcr = [
    'Revolut Bank',
    'GUILLEM JIMENEZ',
    'Détails du virement',
    'Montant',
    'Frais',
    '6,943.50 HKD',
    '€0.50',
    'Confirmation de virement',
    'Généré le 22 déc. 2026',
  ].join('\n');
  assert.deepEqual(suggestions(revolutFrenchOcr), {
    currency: 'HKD',
    amount_minor: 694350,
    transfer_date: '2026-12-22',
    payer: null,
    transfer_reference: null,
  });
});
