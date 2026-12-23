const { normal, identityFor, identitySql, tenantNameColumns } = require('../utils/xeroStatementIdentity');
const { createHash } = require('node:crypto');
const switchboard = require('./switchboardPaymentSlips');
const slips = require('./xeroPaymentSlips');
const vision = require('./visionClient');

const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const dayMs = 86400000;
const textCache = new Map();
const bankRefCache = new Map();
const combinedRefCache = new Map();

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

  const threadIds = new Set(sessions.map(s => s.external_conversation_id).filter(id => uid.test(id || '')));

  // Also check unlinked Switchboard sessions (contact_id IS NULL) matching any
  // collected phone suffix (last 8 digits) or the contact's full name.
  if (threadIds.size < 5) {
    const phoneSuffixes = [...new Set(phones.flatMap(splitPhoneValues)
      .map(v => String(v || '').replace(/\D/g, '').slice(-8))
      .filter(d => d.length === 8))].slice(0, 8);
    const fullName = [contact.first_name, contact.last_name].map(s => String(s || '').trim()).filter(Boolean).join(' ');
    const conds = [];
    const params = [];
    if (phoneSuffixes.length) {
      conds.push(`RIGHT(REGEXP_REPLACE(COALESCE(s.viewer_phone, s.channel_user_id, ''), '[^0-9]', ''), 8) IN (${phoneSuffixes.map(() => '?').join(',')})`);
      params.push(...phoneSuffixes);
    }
    if (fullName.length >= 4) {
      conds.push(`LOWER(COALESCE(s.viewer_name, '')) LIKE LOWER(?)`);
      params.push(`%${fullName}%`);
    }
    if (conds.length) {
      try {
        const [unlinked] = await pool.execute(
          `SELECT DISTINCT s.external_conversation_id
             FROM chat_session s
            WHERE s.contact_id IS NULL
              AND s.channel IN ('email','whatsapp')
              AND s.external_conversation_id IS NOT NULL
              AND (${conds.join(' OR ')})
            ORDER BY s.id DESC
            LIMIT 5`,
          params
        );
        for (const s of unlinked) {
          if (uid.test(s.external_conversation_id || '')) threadIds.add(s.external_conversation_id);
        }
      } catch { /* Optional fallback when chat_session schema differs in tests. */ }
    }
  }

  return [{
    ...contact,
    emails,
    phones,
    threads: [...threadIds].slice(0, 8),
  }];
}

async function contactsFor(pool, org, candidates, statement = null) {
  const ids = candidates.filter(c=>c.kind==='invoice' &&
    ['name','name_and_reference','reference','property_unit','wise_short_name','lease_deposit_reference','outside_bank_scope','partial_name','partial_name_and_reference',
      'remittance_name','remittance_name_and_reference','bank_reference_receipt','combined_invoice_receipt','combined_invoice_name'].includes(c.match_basis)).map(c=>c.id);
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
  const addRef = raw => {
    const cleaned = String(raw || '').trim().toUpperCase()
      .replace(/\(\d{2}[A-Z]{3}\d{2}\)$/, '')
      .replace(/\.{2,}$/, '')
      .trim();
    if (!cleaned || /^(?:TRIV|INV|BILL|RCPT|LEASE)\d/i.test(cleaned)) return;
    const norm = normal(cleaned);
    if (norm.length >= 6 && /[a-z]/i.test(norm) && /\d/.test(norm)) tokens.add(norm);
  };
  for (const part of String(statement?.reference || '').split(/[\s,;]+/)) addRef(part);
  const desc = String(statement?.description || '');
  for (const m of desc.matchAll(/(?:^|\/)(?:EREF|BREF)\/([A-Z0-9-]{6,64})(?=[ \t]*(?:\/|$))/gim)) {
    const t = normal(m[1]);
    if (t.length >= 6) tokens.add(t);
  }
  for (const m of desc.matchAll(/(?:^|[\s,;/])((?:NC|NB|HC|HK|FPS|FT|TRF|TT)[A-Z0-9-]{6,32})(?:\(\d{2}[A-Z]{3}\d{2}\))?(?=$|[\s,;/])/gim)) {
    addRef(m[1]);
  }
  return tokens;
}

function ocrMatchesBankReference(extracted, rawText, expectedRefs) {
  if (!expectedRefs || !expectedRefs.size) return false;
  const extractedRef = normal(extracted?.transfer_reference);
  if (extractedRef.length >= 6 && expectedRefs.has(extractedRef)) return true;
  if (extractedRef.length >= 10) {
    for (const ref of expectedRefs) {
      if (ref.length >= 10 && (extractedRef.startsWith(ref) || ref.startsWith(extractedRef))) return true;
    }
  }
  const tokens = new Set((String(rawText || '').toUpperCase().match(/[A-Z0-9]+(?:-[A-Z0-9]+)*/g) || [])
    .map(normal).filter(t => t.length >= 6));
  for (const ref of expectedRefs) {
    if (tokens.has(ref)) return true;
    if (ref.length >= 10 && [...tokens].some(t => t.length > ref.length && t.startsWith(ref))) return true;
  }
  return false;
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

function agreesWithBank(extracted, statement, item = null) {
  if (extracted.currency !== statement.currency || extracted.amount_minor !== statement.amount_minor) return false;
  const bank = Date.parse(statement.date);
  if (!extracted.transfer_date) {
    if (extracted.amount_source === 'wise_receipt' || extracted.transfer_date_now === true) return true;
    const received = Date.parse(item?.received_at);
    return Number.isFinite(received) && Number.isFinite(bank) && Math.abs(Math.floor(received / dayMs) - bank / dayMs) <= 3;
  }
  const transfer = Date.parse(extracted.transfer_date);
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
    const rawText = await ocrText(org,file,signal,deps.ocr);
    const extracted = slips.suggestions(rawText);
    if (!agreesWithBank(extracted,statement,item)) return null;
    const {sender_email,sender_phone,...source} = item;
    const expectedRefs = statementReferenceTokens(statement);
    return {...source, ...extracted, reference_match: ocrMatchesBankReference(extracted, rawText, expectedRefs)};
  }));
  const items = results.flatMap(r=>r.status==='fulfilled' && r.value ? [r.value] : []);
  limited ||= results.some(r=>r.status==='rejected');
  return {status:limited ? 'limited' : 'complete',items};
}

// Fallback matcher for third-party / alternate-name payers: when normal payer
// name lookup returns no candidates, match strictly by bank reference + exact
// currency & amount on a Switchboard receipt belonging to one of the open
// exact-amount Tenafy invoices.
async function discoverByBankReference(pool, org, statement, openInvoices, deps = {}) {
  const expectedRefs = statementReferenceTokens(statement);
  if (!expectedRefs.size || !Array.isArray(openInvoices) || !openInvoices.length) {
    return { matched_invoice_ids: [], receipt: null };
  }
  const cacheKey = `${org}:${statement.date}:${statement.currency}:${statement.amount_minor}:${[...expectedRefs].sort().join(',')}:${openInvoices.map(i => i.id).sort().join(',')}`;
  if (!deps.bypassCache) {
    const cached = bankRefCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.value;
  }

  const signal = deps.signal || AbortSignal.timeout(8500);
  const fetchList = deps.list || switchboard.list;
  const download = deps.download || switchboard.download;
  const bank = Date.parse(statement.date);

  // Group open exact-amount invoices by tenant (up to 6 unique tenants).
  const byTenant = new Map();
  for (const inv of openInvoices) {
    const tid = String(inv.tenant_id || '').trim();
    if (!tid) continue;
    if (!byTenant.has(tid)) {
      if (byTenant.size >= 6) continue;
      byTenant.set(tid, {
        contact: {
          id: tid,
          first_name: inv.first_name,
          last_name: inv.last_name,
          email: inv.email,
          secondary_email: inv.secondary_email,
          phone: inv.phone,
          secondary_phone: inv.secondary_phone,
        },
        leaseIds: [],
        invoiceIds: [],
      });
    }
    const entry = byTenant.get(tid);
    if (inv.leasing_id) entry.leaseIds.push(String(inv.leasing_id));
    entry.invoiceIds.push(String(inv.id));
  }

  const enrichedTenants = [];
  for (const entry of byTenant.values()) {
    const [enriched] = await loadContactWithThreads(pool, org, entry.contact, entry.leaseIds);
    enrichedTenants.push({ tenantId: entry.contact.id, invoiceIds: entry.invoiceIds, contact: enriched });
  }

  const threadSet = new Set();
  const phoneSet = new Set();
  const emailSet = new Set();
  for (const t of enrichedTenants) {
    for (const id of t.contact.threads) threadSet.add(id);
    for (const p of contactPhones(t.contact, statement.currency)) phoneSet.add(p);
    for (const e of contactEmails(t.contact)) emailSet.add(e);
  }

  const matches = new Map();
  const collect = items => {
    for (const item of items || []) {
      const received = Date.parse(item.received_at);
      if (!Number.isFinite(received) || Math.abs(Math.floor(received / dayMs) - bank / dayMs) > 7) continue;
      matches.set(item.message_id + ':' + item.attachment_id, item);
    }
  };

  try {
    const threadCalls = [...threadSet].slice(0, 6).map(conversationId =>
      fetchList(org, { conversationId, includeSender: true, signal }));
    const selectorList = [
      ...[...phoneSet].map(senderPhone => ({ senderPhone })),
      ...[...emailSet].map(senderEmail => ({ senderEmail })),
    ].slice(0, 12);
    const selectorCalls = selectorList.map(selector =>
      fetchList(org, { date: statement.date, includeSender: true, signal, ...selector }));
    const settled = await Promise.allSettled([...threadCalls, ...selectorCalls]);
    for (const res of settled) {
      if (res.status === 'fulfilled') collect(res.value.items);
    }
  } catch { /* Proceed with whatever attachments were collected. */ }

  const nearby = [...matches.values()].sort(
    (a, b) => Math.abs(Date.parse(a.received_at) - bank) - Math.abs(Date.parse(b.received_at) - bank)
  );

  let verifiedReceipt = null;
  let verifiedItem = null;
  for (const item of nearby.slice(0, 6)) {
    if (signal.aborted) break;
    try {
      const { file } = await download(org, item.message_id, item.attachment_id, undefined, signal);
      const rawText = await ocrText(org, file, signal, deps.ocr);
      const extracted = slips.suggestions(rawText);
      if (!agreesWithBank(extracted, statement, item)) continue;
      if (!ocrMatchesBankReference(extracted, rawText, expectedRefs)) continue;
      const { sender_email, sender_phone, ...source } = item;
      verifiedItem = item;
      verifiedReceipt = { ...source, ...extracted, reference_match: true };
      break;
    } catch { /* Try next candidate attachment. */ }
  }

  let matchedInvoiceIds = [];
  if (verifiedReceipt && verifiedItem) {
    const matchingTenants = enrichedTenants.filter(t => matchingSender(verifiedItem, t.contact, statement.currency));
    if (matchingTenants.length === 1) {
      matchedInvoiceIds = matchingTenants[0].invoiceIds;
    } else if (openInvoices.length === 1) {
      matchedInvoiceIds = [String(openInvoices[0].id)];
    }
  }

  const value = { matched_invoice_ids: matchedInvoiceIds, receipt: verifiedReceipt };
  if (!deps.bypassCache && (matchedInvoiceIds.length || verifiedReceipt)) {
    bankRefCache.delete(cacheKey);
    bankRefCache.set(cacheKey, { value, expires: Date.now() + 5 * 60000 });
    if (bankRefCache.size > 150) bankRefCache.delete(bankRefCache.keys().next().value);
  }
  return value;
}

// Combined-invoice (2–3 open unpaid invoices summing to exact bank amount)
// matcher: checks Switchboard slips for each candidate tenant group (including
// secondary_phone, additional tenants, and unlinked chat_session threads) to
// verify the exact currency + amount + date slip and link the unique tenant.
async function discoverCombinedByReceipt(pool, org, statement, combinedGroups, policy = null, deps = {}) {
  if (!Array.isArray(combinedGroups) || !combinedGroups.length) {
    return { matched_group: null, receipt: null };
  }
  const expectedRefs = statementReferenceTokens(statement);
  const groupKey = combinedGroups.map(g => `${g.tenant_id}:${g.invoices.map(i => i.id).sort().join('+')}`).sort().join('|');
  const cacheKey = `${org}:${statement.date}:${statement.currency}:${statement.amount_minor}:${[...expectedRefs].sort().join(',')}:${groupKey}`;
  if (!deps.bypassCache) {
    const cached = combinedRefCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.value;
  }

  const signal = deps.signal || AbortSignal.timeout(8500);
  const fetchList = deps.list || switchboard.list;
  const download = deps.download || switchboard.download;
  const bank = Date.parse(statement.date);

  const enrichedGroups = [];
  for (const group of combinedGroups.slice(0, 6)) {
    const [enriched] = await loadContactWithThreads(pool, org, group.contact, group.leaseIds || []);
    enrichedGroups.push({ group, contact: enriched });
  }

  const threadSet = new Set();
  const phoneSet = new Set();
  const emailSet = new Set();
  for (const { contact } of enrichedGroups) {
    for (const id of contact.threads) threadSet.add(id);
    for (const p of contactPhones(contact, statement.currency)) phoneSet.add(p);
    for (const e of contactEmails(contact)) emailSet.add(e);
  }

  const matches = new Map();
  const collect = items => {
    for (const item of items || []) {
      const received = Date.parse(item.received_at);
      if (!Number.isFinite(received) || Math.abs(Math.floor(received / dayMs) - bank / dayMs) > 7) continue;
      matches.set(item.message_id + ':' + item.attachment_id, item);
    }
  };

  try {
    const threadCalls = [...threadSet].slice(0, 6).map(conversationId =>
      fetchList(org, { conversationId, includeSender: true, signal }));
    const selectorList = [
      ...[...phoneSet].map(senderPhone => ({ senderPhone })),
      ...[...emailSet].map(senderEmail => ({ senderEmail })),
    ].slice(0, 12);
    const selectorCalls = selectorList.map(selector =>
      fetchList(org, { date: statement.date, includeSender: true, signal, ...selector }));
    const settled = await Promise.allSettled([...threadCalls, ...selectorCalls]);
    for (const res of settled) {
      if (res.status === 'fulfilled') collect(res.value.items);
    }
  } catch { /* Proceed with whatever attachments were collected. */ }

  const nearby = [...matches.values()].sort(
    (a, b) => Math.abs(Date.parse(a.received_at) - bank) - Math.abs(Date.parse(b.received_at) - bank)
  );

  let verifiedReceipt = null;
  let verifiedItem = null;
  for (const item of nearby.slice(0, 6)) {
    if (signal.aborted) break;
    try {
      const { file } = await download(org, item.message_id, item.attachment_id, undefined, signal);
      const rawText = await ocrText(org, file, signal, deps.ocr);
      const extracted = slips.suggestions(rawText);
      if (!agreesWithBank(extracted, statement, item)) continue;
      const refMatched = ocrMatchesBankReference(extracted, rawText, expectedRefs);
      // If both statement and receipt carry distinct non-matching bank refs, reject.
      if (expectedRefs.size && extracted.transfer_reference && normal(extracted.transfer_reference).length >= 6 && !refMatched) {
        continue;
      }
      const { sender_email, sender_phone, ...source } = item;
      verifiedItem = item;
      verifiedReceipt = { ...source, ...extracted, reference_match: refMatched };
      if (refMatched || !expectedRefs.size) break;
    } catch { /* Try next candidate attachment. */ }
  }

  let matchedGroup = null;
  if (verifiedReceipt && verifiedItem) {
    const matching = enrichedGroups.filter(({ contact }) => matchingSender(verifiedItem, contact, statement.currency));
    if (matching.length === 1) {
      matchedGroup = matching[0].group;
    }
  }

  // Fallback without a Switchboard slip ONLY when the bank line explicitly names
  // a unique tenant whose 2–3 open invoices sum to the exact bank amount.
  if (!matchedGroup && policy?.payee && !['identity_conflict', 'identity_unreadable'].includes(policy.mode)) {
    const { matchesCandidate, candidateNames } = require('../utils/xeroStatementIdentity');
    const named = combinedGroups.filter(g => matchesCandidate(policy, {
      kind: 'invoice',
      _identity_names: g.identity_names || candidateNames(g.contact),
      _identity_company: Number(g.contact?.type) === 1,
    }));
    if (named.length === 1) matchedGroup = named[0];
  }

  const value = { matched_group: matchedGroup, receipt: verifiedReceipt };
  if (!deps.bypassCache && (matchedGroup || verifiedReceipt)) {
    combinedRefCache.delete(cacheKey);
    combinedRefCache.set(cacheKey, { value, expires: Date.now() + 5 * 60000 });
    if (combinedRefCache.size > 150) combinedRefCache.delete(combinedRefCache.keys().next().value);
  }
  return value;
}

module.exports = { discover, discoverByBankReference, discoverCombinedByReceipt, ocrText, contactsFor, statementReferenceTokens };
