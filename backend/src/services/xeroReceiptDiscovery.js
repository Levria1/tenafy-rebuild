const { normal, identityFor, identitySql, tenantNameColumns } = require('../utils/xeroStatementIdentity');
const { createHash } = require('node:crypto');
const switchboard = require('./switchboardPaymentSlips');
const slips = require('./xeroPaymentSlips');
const vision = require('./visionClient');

const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const dayMs = 86400000;
const textCache = new Map();

function email(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) ? value.trim().toLowerCase() : '';
}
function phone(value, currency) {
  const digits = typeof value === 'string' ? value.replace(/[\s().+-]/g,'').replace(/^00/,'') : '';
  if (!/^\d{8,15}$/.test(digits)) return '';
  return currency === 'HKD' && digits.length === 8 ? '852'+digits : digits;
}
function splitPhoneValues(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  return value.split(/[,;/\n]+/).map(part => part.trim()).filter(Boolean);
}
function contactEmails(contact) {
  const raw = [contact?.email, contact?.secondary_email, ...(Array.isArray(contact?.emails) ? contact.emails : [])];
  return [...new Set(raw.map(email).filter(Boolean))];
}
function contactPhones(contact, currency) {
  const raw = [contact?.phone, contact?.secondary_phone, ...(Array.isArray(contact?.phones) ? contact.phones : [])];
  return [...new Set(raw.flatMap(splitPhoneValues).map(v => phone(v, currency)).filter(Boolean))];
}

async function loadContactWithThreads(pool, org, contact, leaseIds = []) {
  const uniqueLeaseIds = [...new Set((leaseIds || []).map(id => String(id || '').trim()).filter(Boolean))].slice(0, 5);
  let leaseRows = [];
  if (uniqueLeaseIds.length) {
    [leaseRows] = await pool.execute(
      `SELECT CAST(l.id AS CHAR) AS id, CAST(l.tenant_id AS CHAR) AS tenant_id, l.contact_phone
         FROM leasing l
        WHERE l.deleted_at IS NULL AND l.id IN (${uniqueLeaseIds.map(() => '?').join(',')})
        LIMIT 5`,
      uniqueLeaseIds
    );
  } else {
    [leaseRows] = await pool.execute(
      `SELECT CAST(l.id AS CHAR) AS id, CAST(l.tenant_id AS CHAR) AS tenant_id, l.contact_phone
         FROM leasing l
        WHERE l.deleted_at IS NULL
          AND (l.tenant_id = ? OR EXISTS (
                SELECT 1 FROM leasing_additional_tenant lat
                 WHERE lat.leasing_id = l.id AND lat.tenant_id = ?
              ))
        ORDER BY (l.end_date IS NULL OR l.end_date >= CURDATE()) DESC, l.start_date DESC
        LIMIT 5`,
      [contact.id, contact.id]
    );
  }

  const resolvedLeaseIds = [...new Set([...uniqueLeaseIds, ...leaseRows.map(l => l.id).filter(Boolean)])].slice(0, 5);
  let coTenants = [];
  if (resolvedLeaseIds.length) {
    const placeholders = resolvedLeaseIds.map(() => '?').join(',');
    [coTenants] = await pool.execute(
      `SELECT DISTINCT CAST(t.id AS CHAR) AS id, t.email, t.secondary_email, t.phone, t.secondary_phone
         FROM tenant t
        WHERE t.org_id = ? AND t.deleted_at IS NULL
          AND (
            t.id IN (SELECT l.tenant_id FROM leasing l WHERE l.id IN (${placeholders}) AND l.deleted_at IS NULL)
            OR t.id IN (SELECT lat.tenant_id FROM leasing_additional_tenant lat WHERE lat.leasing_id IN (${placeholders}))
          )
        LIMIT 10`,
      [org, ...resolvedLeaseIds, ...resolvedLeaseIds]
    );
  }

  const allContacts = [contact, ...coTenants];
  const contactIds = [...new Set(allContacts.map(c => String(c.id || '').trim()).filter(Boolean))].slice(0, 10);
  const emails = [...new Set(allContacts.flatMap(c => [c.email, c.secondary_email]).filter(Boolean))];
  const phones = [...new Set([
    ...allContacts.flatMap(c => [c.phone, c.secondary_phone]),
    ...leaseRows.flatMap(l => splitPhoneValues(l.contact_phone)),
  ].filter(Boolean))];

  const [sessions] = await pool.execute(
    `SELECT DISTINCT s.external_conversation_id
       FROM chat_session s
      WHERE s.contact_id IN (${contactIds.map(() => '?').join(',')})
        AND s.channel IN ('email','whatsapp')
        AND s.external_conversation_id IS NOT NULL
      ORDER BY s.external_conversation_id
      LIMIT 8`,
    contactIds
  );

  return [{
    ...contact,
    emails,
    phones,
    threads: sessions.map(s => s.external_conversation_id).filter(id => uid.test(id || '')),
  }];
}

async function contactsFor(pool, org, candidates, statement = null) {
  const ids = candidates.filter(c=>c.kind==='invoice' &&
    ['name','name_and_reference','reference','property_unit','wise_short_name','lease_deposit_reference','outside_bank_scope','partial_name','partial_name_and_reference',
      'remittance_name','remittance_name_and_reference'].includes(c.match_basis)).map(c=>c.id);
  if (ids.length) {
    const [rows] = await pool.execute(
      `SELECT DISTINCT CAST(t.id AS CHAR) AS id, t.email, t.secondary_email, t.phone, t.secondary_phone,
              CAST(i.leasing_id AS CHAR) AS leasing_id
         FROM invoice i
         JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id AND t.deleted_at IS NULL
        WHERE i.org_id=? AND i.id IN (${ids.map(()=>'?').join(',')}) AND i.deleted_at IS NULL
        LIMIT 10`,
      [org,...ids]
    );
    const byTenant = new Map();
    for (const row of rows) {
      if (!byTenant.has(row.id)) byTenant.set(row.id, { contact: row, leaseIds: [] });
      if (row.leasing_id) byTenant.get(row.id).leaseIds.push(row.leasing_id);
    }
    if (byTenant.size === 1) {
      const [{ contact, leaseIds }] = byTenant.values();
      return loadContactWithThreads(pool, org, contact, leaseIds);
    }
  }
  // Fallback for combined/partial payments (e.g. Rent + Electricity) where no
  // single invoice matches the exact bank amount, but the bank statement names
  // a unique tenant via payee / /ORDP/ / /REMI/.
  if (statement) {
    const policy = identityFor(statement);
    if (policy.payee && !['identity_conflict', 'identity_unreadable'].includes(policy.mode)) {
      const namePolicy = { ...policy, references: [] };
      const where = identitySql(namePolicy, {
        names: tenantNameColumns('t'),
        partialName: "CONCAT_WS(' ',t.first_name,t.middle_name,t.last_name)",
      });
      if (where.sql && where.sql !== '1=0') {
        const [tenants] = await pool.execute(
          `SELECT DISTINCT CAST(t.id AS CHAR) AS id, t.email, t.secondary_email, t.phone, t.secondary_phone
             FROM tenant t
            WHERE t.org_id=? AND t.deleted_at IS NULL AND (${where.sql})
            LIMIT 2`,
          [org, ...where.params]
        );
        if (tenants.length === 1) return loadContactWithThreads(pool, org, tenants[0]);
      }
    }
  }
  return [];
}

function statementReferenceTokens(statement) {
  const tokens = new Set();
  const ref = normal(statement?.reference);
  if (ref.length >= 6) tokens.add(ref);
  const desc = String(statement?.description || '');
  for (const m of desc.matchAll(/(?:^|\/)(?:EREF|BREF)\/([A-Z0-9-]{6,64})(?=[ \t]*(?:\/|$))/gim)) {
    const t = normal(m[1]);
    if (t.length >= 6) tokens.add(t);
  }
  return tokens;
}

function matchingSender(item, contact, currency) {
  const emails = contactEmails(contact);
  const phones = contactPhones(contact, currency);
  const sender = item.channel === 'email' ? email(item.sender_email) : phone(item.sender_phone,currency);
  const expected = item.channel === 'email' ? emails : phones;
  if (sender && expected.length) return expected.includes(sender);
  return contact.threads.includes(item.conversation_id);
}

async function ocrText(org, file, signal, ocr = vision) {
  const bytes = file.buffer;
  if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes.length > slips.MAX_BYTES) throw Error('Unsupported receipt size.');
  const [mime] = slips.fileType(bytes);
  if (mime !== file.mimetype) throw Error('Receipt content differs from its media type.');
  const key = org+':'+createHash('sha256').update(bytes).digest('hex');
  const cached = textCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.text;
  const text = String(await (mime==='application/pdf' ? ocr.extractPdfText(bytes,signal) : ocr.extractText(bytes,signal)) || '')
    .trim().slice(0,12000);
  textCache.delete(key);
  textCache.set(key,{text,expires:Date.now()+10*60000});
  if (textCache.size > 150) textCache.delete(textCache.keys().next().value);
  return text;
}

function agreesWithBank(extracted, statement) {
  if (extracted.currency !== statement.currency || extracted.amount_minor !== statement.amount_minor) return false;
  if (!extracted.transfer_date) return extracted.amount_source === 'wise_receipt';
  const transfer = Date.parse(extracted.transfer_date), bank = Date.parse(statement.date);
  return Number.isFinite(transfer) && Math.abs(transfer-bank) <= 7*dayMs;
}

async function discover(pool, org, statement, leads, deps = {}) {
  const [contact] = await (deps.contactsFor || contactsFor)(pool,org,leads,statement);
  const emails = contact ? contactEmails(contact) : [];
  const phones = contact ? contactPhones(contact, statement.currency) : [];
  if (!contact || (!contact.threads.length && !emails.length && !phones.length)) {
    return {status:'no_contact',items:[]};
  }
  const signal = deps.signal || AbortSignal.timeout(8500);
  const fetchList = deps.list || switchboard.list;
  const download = deps.download || switchboard.download;
  const bank = Date.parse(statement.date);
  const matches = new Map();
  let limited = false;
  const collect = items => {
    for (const item of items) {
      if (!matchingSender(item,contact,statement.currency) ||
          Math.abs(Math.floor(Date.parse(item.received_at)/dayMs)-bank/dayMs)>7) continue;
      matches.set(item.message_id+':'+item.attachment_id,item);
    }
  };
  try {
    // Known threads avoid scanning the broad date listing when they supply evidence.
    const targeted = await Promise.allSettled(contact.threads.slice(0,5).map(conversationId =>
      fetchList(org,{conversationId,includeSender:true,signal})));
    for (const result of targeted) {
      if (result.status === 'fulfilled') collect(result.value.items);
      if (result.status === 'rejected' || result.value.truncated) limited = true;
    }
    if (contact.threads.length > 5) limited = true;
    if (matches.size < 3) {
      const allSelectors = [...phones.map(senderPhone=>({senderPhone})), ...emails.map(senderEmail=>({senderEmail}))];
      const selectors = allSelectors.slice(0, 12);
      if (allSelectors.length > 12) limited = true;
      const scoped = await Promise.allSettled(selectors.map(selector=>
        fetchList(org,{date:statement.date,includeSender:true,signal,...selector})));
      for (const result of scoped) {
        if (result.status === 'fulfilled') collect(result.value.items);
        if (result.status === 'rejected' || result.value.truncated) limited = true;
      }
      // Older Switchboard installations reject the new sender filters.
      // Fall back to the bounded date list and apply the same filters locally.
      if (scoped.some(result=>result.status==='rejected' && result.reason?.status===400)) {
        let cursor;
        for (let page=0; page<6 && !signal.aborted; page++) {
          const data = await fetchList(org,{date:statement.date,cursor,includeSender:true,signal});
          collect(data.items);
          cursor = data.next_cursor;
          if (!cursor || matches.size >= 3) break;
        }
      }
      if (scoped.length && !matches.size && !targeted.some(result=>result.status==='fulfilled') &&
          scoped.every(result=>result.status==='rejected' && result.reason?.status!==400)) {
        return {status:'unavailable',items:[]};
      }
    }
  } catch {
    if (!matches.size) return {status:'unavailable',items:[]};
    limited = true;
  }
  const nearby = [...matches.values()].sort((a,b)=>Math.abs(Date.parse(a.received_at)-bank)-Math.abs(Date.parse(b.received_at)-bank));
  limited ||= signal.aborted || nearby.length > 3;
  const results = await Promise.allSettled(nearby.slice(0,3).map(async item => {
    signal.throwIfAborted();
    const {file} = await download(org,item.message_id,item.attachment_id,undefined,signal);
    const extracted = slips.suggestions(await ocrText(org,file,signal,deps.ocr));
    if (!agreesWithBank(extracted,statement)) return null;
    const {sender_email,sender_phone,...source} = item;
    const expectedRefs = statementReferenceTokens(statement);
    const extractedRef = normal(extracted.transfer_reference);
    return {...source, ...extracted, reference_match: extractedRef.length >= 6 && expectedRefs.has(extractedRef)};
  }));
  const items = results.flatMap(r=>r.status==='fulfilled' && r.value ? [r.value] : []);
  limited ||= results.some(r=>r.status==='rejected');
  return {status:limited ? 'limited' : 'complete',items};
}

module.exports = { discover, ocrText, contactsFor };
