const { createHash, randomUUID } = require('node:crypto');
const vision = require('./visionClient');
const { currencyDigits, decimalMinor } = require('./xeroBrowserLookup');

const MAX_BYTES = 5 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fieldsSql = `s.id,s.file_name,s.mime_type,s.source_channel,s.source_reference,s.ocr_state,
  s.currency,s.amount_minor,DATE_FORMAT(s.transfer_date,'%Y-%m-%d') AS transfer_date,
  s.payer,s.transfer_reference,s.verified_at`;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

function clean(value, max) {
  return String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
}

function fileType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['image/png', 'png'];
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return ['image/jpeg', 'jpg'];
  if (bytes.subarray(0, 5).toString() === '%PDF-') return ['application/pdf', 'pdf'];
  fail('Choose a PNG, JPEG or PDF deposit slip.', 415);
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return date.getUTCFullYear() >= 2000 && date.getUTCFullYear() < 2100 && date.toISOString().slice(0, 10) === value;
}

function parseSlipDate(raw) {
  const s = String(raw || '').trim()
    .replace(/^(?:généré le|genere le|le|on|date)\s+/i, '')
    .replace(/[,\s]+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|hkt|gmt|utc|cet|cest|香港時間))?$/i, '')
    .trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return validDate(s) ? s : null;
  let m = /^(20\d{2})[年/](\d{1,2})[月/](\d{1,2})日?$/.exec(s);
  if (m) {
    const iso = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
    return validDate(iso) ? iso : null;
  }
  const monthMap = {
    jan: 1, janv: 1, ene: 1, gen: 1,
    feb: 2, fev: 2, fevr: 2,
    mar: 3, mars: 3,
    apr: 4, avr: 4, abr: 4,
    may: 5, mai: 5, mag: 5,
    jun: 6, juin: 6, giu: 6,
    jul: 7, juil: 7, lug: 7,
    aug: 8, aout: 8, ago: 8,
    sep: 9, sept: 9, set: 9,
    oct: 10, okt: 10, ott: 10,
    nov: 11,
    dec: 12, dic: 12, dez: 12,
  };
  const lookupMonth = token => {
    const cleanMon = String(token || '').normalize('NFD').replace(/[\u0300-\u036f.]/g, '').toLowerCase();
    return monthMap[cleanMon] || monthMap[cleanMon.slice(0, 4)] || monthMap[cleanMon.slice(0, 3)] || 0;
  };
  const cleaned = s.replace(/^(?:today|yesterday)[,\s]+/i, '')
    .replace(/^(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?[,\s]+/i, '')
    .trim();
  m = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([\p{L}.]{3,12})[\s-]+(20\d{2})$/iu.exec(cleaned);
  if (m) {
    const mon = lookupMonth(m[2]);
    if (!mon) return null;
    const iso = `${m[3]}-${String(mon).padStart(2, '0')}-${String(Number(m[1])).padStart(2, '0')}`;
    return validDate(iso) ? iso : null;
  }
  m = /^([\p{L}.]{3,12})[\s-]+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})$/iu.exec(cleaned);
  if (m) {
    const mon = lookupMonth(m[1]);
    if (!mon) return null;
    const iso = `${m[3]}-${String(mon).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
    return validDate(iso) ? iso : null;
  }
  return null;
}

function normalizeCurrencyCode(raw) {
  const upper = String(raw || '').trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'HK$' || upper === 'HKO' || upper === 'HK0' || upper === '港幣' || upper === '港元' || upper === '港币') return 'HKD';
  return upper;
}

function suggestions(text) {
  // Leave unreadable or ambiguous values blank. OCR never verifies a payment.
  const unique = regex => {
    const matches = [...new Set([...text.matchAll(regex)].map(match => match[1].trim()))];
    return matches.length === 1 ? matches[0] : null;
  };
  const statedCurrency = unique(/\b(HKD|USD|EUR|GBP|SGD|JPY|CNY|AUD|CAD|CHF|NZD)(?=\b|\d)/gi)?.toUpperCase() || null;
  const labelled = [...text.matchAll(/^[ \t]*(?:transfer amount|payment amount|amount paid|amount|montant|轉賬金額|转账金额|付款金額|付款金额|金額|金额)[ \t]*[:：]?(?:[ \t]*\r?\n){0,2}[ \t]*(HK\$|HK0|HKO|港幣|港元|港币|[A-Z]{3}|\$)?[ \t]*([0-9][0-9,.]*)[ \t]*(?:(HK\$|HK0|HKO|港幣|港元|港币|[A-Z]{3}))?[ \t]*$/gim)];
  // Wise's payment receipt repeats the amount in a sentence, for example
  // "We sent 15,000 HKD to ...". The label prevents unrelated totals matching.
  const wise = [...text.matchAll(/^[ \t]*(?:we|you) sent[ \t]+([0-9][0-9,.]*)[ \t]+([A-Z]{3})[ \t]+to[ \t]+\S/gim)];
  const completed = /^[ \t]*transfer completed[ \t]*$/im.test(text);
  const bank = completed ? [...text.matchAll(/^[ \t]*successfully transferred[ \t]+([A-Z]{3})[ \t]+([0-9][0-9,.]*)[ \t]+to(?:[ \t]+\S|[ \t]*\r?$)/gim)] : [];
  // Hang Seng Bank inline sentence: "HKD6,500.00 has been successfully transferred to account ... on 2026-12-21 16:02."
  const hangSeng = [...text.matchAll(/\b(HKD|USD|EUR|GBP|SGD|JPY|CNY|AUD|CAD|CHF|NZD)[ \t]*([0-9][0-9,]*(?:\.\d{1,2})?)[ \t]+has been successfully transferred\b/gi)];
  const transfers = [
    ...wise.map(match => [match[1], match[2]]),
    ...bank.map(match => [match[2], match[1]]),
    ...hangSeng.map(match => [match[2], match[1]]),
  ];
  // Columnar OCR (e.g. HSBC HK Chinese/English transfer slips, ATM advices,
  // Revolut PDFs) often lists left-column labels together before values.
  const hasSlipHeader = /(?:金額|金额|轉賬|转账|amount|montant|virement|transfer|payment|receipt|付款|customer advice|confirmation)/i.test(text);
  const standaloneAmounts = !labelled.length && !transfers.length && hasSlipHeader
    ? [...text.matchAll(/^[ \t]*(?:(HK\$|HK0|HKO|港幣|港元|港币|HKD|USD|EUR|GBP|SGD|JPY|CNY|AUD|CAD|CHF|NZD)[ \t]*\$?[ \t]*([0-9][0-9,]*(?:\.\d{1,2})?)|([0-9][0-9,]*(?:\.\d{1,2})?)[ \t]*(HK\$|HK0|HKO|港幣|港元|港币|HKD|USD|EUR|GBP|SGD|JPY|CNY|AUD|CAD|CHF|NZD))[ \t]*$/gim)]
      .map(m => [m[2] || m[3], normalizeCurrencyCode(m[1] || m[4])])
    : [];
  const sentCurrencies = new Set([...transfers, ...standaloneAmounts].map(([, c]) => String(c || '').toUpperCase()).filter(Boolean));
  const labelledCurrencies = new Set(labelled.map(m => normalizeCurrencyCode(m[1] && m[1] !== '$' ? m[1] : m[3])).filter(c => c && /^(?:HKD|USD|EUR|GBP|SGD|JPY|CNY|AUD|CAD|CHF|NZD)$/.test(c)));
  const currency = (transfers.length || standaloneAmounts.length)
    ? (sentCurrencies.size === 1 ? [...sentCurrencies][0] : statedCurrency)
    : (statedCurrency || (labelledCurrencies.size === 1 ? [...labelledCurrencies][0] : null));
  const amounts = [...labelled.map(m => m[2]), ...transfers.map(([a]) => a), ...standaloneAmounts.map(([a]) => a)];
  const amountValues = [...new Set(amounts.map(v => v.replaceAll(',', '')))];
  const rawAmount = amountValues.length === 1 &&
    amounts.every(v => /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(v)) ? amountValues[0] : null;
  const wiseAmount = wise.length > 0 && !bank.length && wise.every(match => match[2].toUpperCase() === currency);
  const transferDateNow = /(?:^|\n)[ \t]*(?:transfer date|轉賬日期|转账日期)[ \t]*[:：]?[\s\S]{0,120}(?:^|\n)[ \t]*(?:now|即時|立即)[ \t]*(?=\r?$|\n)/im.test(text);
  let dateMatches = [...new Set([...text.matchAll(/^[ \t]*(?:transfer date|payment date|transaction date|date and time|date de l['’]op[ée]ration|g[ée]n[ée]r[ée] le|date|轉賬日期|转账日期|付款日期|交易日期|日期及時間|日期)[ \t]*[:：]?(?:[ \t]*\r?\n){0,2}[ \t]*([^\r\n]+?)[ \t]*$/gim)]
    .map(m => parseSlipDate(m[1]))
    .filter(Boolean))];
  if (!dateMatches.length) {
    // Inline Hang Seng / bank confirmation sentence dates ("... on 2026-12-21 16:02")
    const inlineIso = [...text.matchAll(/\b(?:on|le|date)\s+(20\d{2}-\d{2}-\d{2})(?:\s+\d{1,2}:\d{2})?/gi)]
      .map(m => parseSlipDate(m[1])).filter(Boolean);
    dateMatches = [...new Set(inlineIso)];
  }
  if (!dateMatches.length && hasSlipHeader) {
    const standaloneDates = [
      ...[...text.matchAll(/(?:^|\n)[ \t]*(20\d{2}年\d{1,2}月\d{1,2}日)[ \t]*(?=\r?$|\n)/g)].map(m => m[1]),
      ...[...text.matchAll(/(?:^|\n)[ \t]*(?:g[ée]n[ée]r[ée] le\s+)?((?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?[,\s]+)?\d{1,2}(?:st|nd|rd|th)?[\s-]+[\p{L}.]{3,12}[\s-]+20\d{2}(?:[,\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm|hkt|gmt|utc))?)?)[ \t]*(?=\r?$|\n)/gimu)].map(m => m[1]),
    ];
    dateMatches = [...new Set(standaloneDates.map(parseSlipDate).filter(Boolean))];
  }
  const date = dateMatches.length === 1 ? dateMatches[0] : null;
  let amount = null;
  if (currency && rawAmount && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(rawAmount)) {
    try { amount = decimalMinor(rawAmount.replaceAll(',', ''), currencyDigits(currency)); } catch { /* Manual review. */ }
  }
  const reference = unique(/^[ \t]*(?:receipt number|transaction reference(?: number)?|transfer reference(?: number)?|fps reference(?: number)?|end to end reference|r[ée]f[ée]rence de la transaction|reference(?: number)?|參考編號|参考编号|交易編號|交易编号|轉賬編號|转账编号|轉數快參考編號|收據編號|收据编号)[ \t]*(?:[:：][ \t]*|\r?\n[ \t]*)([A-Z0-9][A-Z0-9-]{5,63})[ \t]*$/gim);
  const transactionId = completed ? unique(/^[ \t]*transaction id[ \t]*[:：]?[ \t]*(?:\r?\n[ \t]*)?([a-z0-9-]{6,64})[ \t]*$/gim) : null;
  return {
    currency, amount_minor: amount,
    ...(wiseAmount && amount ? {amount_source:'wise_receipt'} : {}),
    ...(transferDateNow && !validDate(date) ? {transfer_date_now:true} : {}),
    transfer_date: validDate(date) ? date : null,
    payer: clean(unique(/^\s*(?:payer|sender|remitter)\s*[:：]\s*([^\r\n]+)$/gim), 180) || null,
    transfer_reference: clean(reference && transactionId && reference.toLowerCase() !== transactionId.toLowerCase()
      ? null : reference || transactionId, 180) || null,
  };
}

function verifiedFields(body) {
  if (!body || body.confirmed !== true) fail('Confirm the details against the original slip.');
  const currency = String(body.currency || '').toUpperCase();
  const digits = currencyDigits(currency);
  const raw = body.amount;
  if (typeof raw !== 'string' || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)) fail('Enter the exact transfer amount.');
  const amount = decimalMinor(raw.replaceAll(',', ''), digits);
  if (!amount || amount > 99999999999999 || !validDate(body.transfer_date)) fail('Enter a valid transfer amount and date.');
  return [currency, amount, body.transfer_date, clean(body.payer, 180) || null, clean(body.transfer_reference, 180) || null];
}

async function getSlip(pool, org, id, includeOcr = false) {
  if (!UUID.test(id)) fail('Invalid slip ID.');
  const [[row]] = await pool.execute(`SELECT ${fieldsSql}${includeOcr ? ',s.ocr_text' : ''}
    FROM xero_payment_slip s WHERE s.org_id=? AND s.id=?`, [org,id]);
  if (!row) fail('Slip not found.', 404);
  return row;
}

async function importSlip(pool, org, user, file, body, ocr = vision) {
  const bytes = file?.buffer;
  if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes.length > MAX_BYTES) fail('Upload one file up to 5 MB.');
  const [mime, ext] = fileType(bytes);
  if (file.mimetype && file.mimetype !== mime && file.mimetype !== 'application/octet-stream') fail('File content does not match its type.', 415);
  const channel = body?.source_channel;
  if (!['email', 'whatsapp', 'other'].includes(channel)) fail('Choose the slip source.');
  const hash = createHash('sha256').update(bytes).digest();
  const id = randomUUID();
  const name = clean(file.originalname, 150).replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9 _.-]/g, '_') || 'payment-slip';
  const [insert] = await pool.execute(`INSERT INTO xero_payment_slip
      (id,org_id,sha256,file_name,mime_type,original,source_channel,source_reference,imported_by)
    VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
  [id,org,hash,`${name}.${ext}`,mime,bytes,channel,clean(body.source_reference,255)||null,user]);
  const [[saved]] = await pool.execute('SELECT id FROM xero_payment_slip WHERE org_id=? AND sha256=?',[org,hash]);
  if (insert.affectedRows === 1 && saved.id === id) {
    let text = '';
    try { text = String(await (mime === 'application/pdf' ? ocr.extractPdfText(bytes) : ocr.extractText(bytes)) || '').trim().slice(0,12000); }
    catch { /* Preserve the original for staff to review. */ }
    const draft = suggestions(text);
    await pool.execute(`UPDATE xero_payment_slip SET ocr_state=?,ocr_text=?,currency=?,amount_minor=?,
      transfer_date=?,payer=?,transfer_reference=? WHERE org_id=? AND id=? AND verified_at IS NULL`,
    [text ? 'extracted' : 'needs_review',text||null,draft.currency,draft.amount_minor,draft.transfer_date,
      draft.payer,draft.transfer_reference,org,id]);
  }
  const slip = await getSlip(pool, org, saved.id, true);
  if (slip.verified_at || !slip.ocr_text) return slip;
  // A duplicate import may have been parsed before this receipt format was supported.
  const { amount_source, ...draft } = suggestions(slip.ocr_text);
  return { ...slip, ...draft };
}

async function verify(pool, org, id, user, body) {
  await getSlip(pool,org,id);
  const [result] = await pool.execute(`UPDATE xero_payment_slip SET currency=?,amount_minor=?,transfer_date=?,
    payer=?,transfer_reference=?,verified_by=?,verified_at=NOW() WHERE org_id=? AND id=? AND verified_at IS NULL`,
  [...verifiedFields(body), user, org,id]);
  if (result.affectedRows !== 1) fail('This slip has already been verified.',409);
  return getSlip(pool,org,id);
}

async function candidates(pool, org, mapping, statement) {
  const [rows] = await pool.execute(`SELECT ${fieldsSql},r.invoice_id,r.reviewed_at
    FROM xero_payment_slip s LEFT JOIN xero_payment_slip_review r ON r.org_id=s.org_id AND r.slip_id=s.id
    WHERE s.org_id=? AND s.verified_at IS NOT NULL AND s.currency=? AND s.amount_minor=?
    AND s.transfer_date BETWEEN DATE_SUB(?,INTERVAL 7 DAY) AND DATE_ADD(?,INTERVAL 7 DAY)
    AND (r.slip_id IS NULL OR (r.xero_account_id=? AND r.statement_id=?))
    ORDER BY ABS(DATEDIFF(s.transfer_date,?)),s.id LIMIT 10`,
  [org,statement.currency,statement.amount_minor,statement.date,statement.date,mapping.xero_account_id,statement.id_suffix,statement.date]);
  return rows;
}

async function original(pool,org,id) {
  if (!UUID.test(id)) fail('Invalid slip ID.');
  const [[file]] = await pool.execute(`SELECT file_name AS name,mime_type AS type,original AS bytes,HEX(sha256) AS hash
    FROM xero_payment_slip WHERE org_id=? AND id=?`,[org,id]);
  if (!file) fail('Slip not found.',404);
  if (createHash('sha256').update(file.bytes).digest('hex') !== file.hash.toLowerCase()) fail('Slip data could not be verified.',409);
  return file;
}

async function approve(pool, org, user, id, mapping, statement, invoiceId) {
  const list = await candidates(pool,org,mapping,statement);
  if (!list.some(slip=>slip.id===id)) fail('This slip does not match this bank line or has already been used.',409);
  await pool.execute(`INSERT INTO xero_payment_slip_review
    (org_id,slip_id,xero_account_id,statement_id,invoice_id,reviewed_by)
    VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE slip_id=slip_id`,
  [org,id,mapping.xero_account_id,statement.id_suffix,invoiceId,user]);
  const [[review]] = await pool.execute(`SELECT xero_account_id,statement_id,invoice_id
    FROM xero_payment_slip_review WHERE org_id=? AND slip_id=?`,[org,id]);
  if (review?.xero_account_id!==mapping.xero_account_id || review.statement_id!==statement.id_suffix ||
      String(review.invoice_id)!==String(invoiceId)) fail('This slip is already confirmed for a different match.',409);
  return original(pool,org,id);
}

module.exports = { MAX_BYTES, fileType, importSlip, getSlip, verify, candidates, original, approve, suggestions };
