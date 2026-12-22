// Read-only preparation for an explicit browser fill. No Xero write API calls.
const { randomUUID } = require('node:crypto');
const browser = require('./xeroBrowserLookup');
const xero = require('./xeroClient');
const { normal } = require('../utils/xeroStatementIdentity');
const { personOrCompanyName } = require('../utils/personName');
const { numberTokens } = require('./xeroUtilityHistory');
const fail = (message,status=409) => { throw Object.assign(new Error(message),{status,reviewError:true}); };
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const networkCodes = new Set([
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT',
]);
const oauthCodes = new Set(['invalid_grant', 'invalid_client', 'temporarily_unavailable']);

function upstreamFailure(error) {
  const upstream = error?.cause ?? error;
  const status = upstream?.response?.status;
  const networkCode = upstream?.code;
  const oauthCode = upstream?.response?.data?.error;
  return {
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { upstream_status: status } : {}),
    ...(networkCodes.has(networkCode) ? { network_code: networkCode } : {}),
    ...(oauthCodes.has(oauthCode) ? { oauth_error: oauthCode } : {}),
  };
}

async function previewAllocation(pool, orgId, body, options = {}) {
  if (body?.expected_org_id !== String(orgId)) fail('Reconnect to the expected Tenafy organisation.');
  const code = typeof body.invoice_code === 'string' ? body.invoice_code.trim() : '';
  if (!/^[A-Z0-9][A-Z0-9_-]{2,49}$/i.test(code)) fail('Enter an exact Tenafy invoice reference.',400);
  const statement = browser.validateStatement(body.statement);
  const account = browser.normalizeAccountId(body.xero_account_id);
  const slug = browser.slug(body.ui_org_slug);
  const mapping = await browser.resolveMapping(pool,orgId,slug,account,statement,options);
  const propertyScope = browser.propertyScopeFor(mapping,statement);
  const [rows] = await pool.execute(`
    SELECT i.id,i.invoice_code,i.amount,t.first_name,t.middle_name,t.last_name,t.company_name,t.type,
      p.display_name AS property_name,u.name AS unit_name,
      i.amount-COALESCE((SELECT SUM(al.amount) FROM accounting_line al
        JOIN accounting a ON a.id=al.accounting_id AND a.org_id=i.org_id AND a.deleted_at IS NULL
        WHERE al.invoice_code=i.invoice_code AND al.deleted_at IS NULL),0) AS outstanding,
      EXISTS(SELECT 1 FROM accounting_line al
        JOIN accounting a ON a.id=al.accounting_id AND a.org_id=i.org_id AND a.deleted_at IS NULL
        WHERE al.invoice_code=i.invoice_code AND al.deleted_at IS NULL
          AND NULLIF(TRIM(a.currency_type),'') IS NULL) AS legacy_currency_labels
    FROM invoice i
    JOIN property p ON p.id=i.property_id AND p.org_id=i.org_id AND p.deleted_at IS NULL AND ${propertyScope.sql}
    LEFT JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id AND t.deleted_at IS NULL
    LEFT JOIN unit u ON u.id=i.unit_id AND u.property_id=p.id AND u.deleted_at IS NULL
    WHERE i.org_id=? AND i.deleted_at IS NULL AND i.status IN (0,2)
      AND i.currency_id=? AND i.type=? AND UPPER(i.invoice_code)=?
      AND NOT EXISTS (SELECT 1 FROM accounting_line al
        JOIN accounting a ON a.id=al.accounting_id AND a.org_id=i.org_id AND a.deleted_at IS NULL
        WHERE al.invoice_code=i.invoice_code AND al.deleted_at IS NULL
          AND (a.currency_id IS NULL OR a.currency_id<>i.currency_id
            OR (NULLIF(TRIM(a.currency_type),'') IS NOT NULL AND UPPER(TRIM(a.currency_type))<>?)))
    LIMIT 2`,[...propertyScope.params,orgId,mapping.currency_id,statement.direction==='received'?0:1,code.toUpperCase(),statement.currency]);
  if (rows.length !== 1) fail('No unique open invoice with that reference in this bank and currency.',404);
  const invoice = rows[0];
  const outstanding = browser.decimalMinor(invoice.outstanding,statement.digits);
  if (!outstanding) fail('This invoice has no verified outstanding balance.');
  const applied = Math.min(statement.amount_minor,outstanding);
  return {
    org_id:String(orgId),ui_org_slug:slug,xero_account_id:account,statement_id:statement.id_suffix,
    currency:statement.currency,bank_minor:statement.amount_minor,outstanding_minor:outstanding,
    invoice_minor:applied,bank_unallocated_minor:statement.amount_minor-applied,
    invoice_remaining_minor:outstanding-applied,financial_writes:false,
    legacy_currency_labels:Number(invoice.legacy_currency_labels)===1,
    invoice:{ id:String(invoice.id),code:invoice.invoice_code,name:personOrCompanyName(invoice),
      property:invoice.property_name,unit:invoice.unit_name },
  };
}
function matchingPropertyOptions(options, propertyName) {
  const wanted = normal(propertyName);
  if (!wanted) return [];
  const exact = options.filter(option => normal(option.name) === wanted);
  if (exact.length) return exact;
  const words = String(propertyName).match(/[\p{L}\p{N}]+/gu) || [];
  const initials = words.length >= 2 && words.length <= 5 ? words.map(word => word[0]).join('').toUpperCase() : '';
  return options.filter(option => {
    const inner = /\(([^()]*)\)\s*$/.exec(option.name)?.[1].trim();
    if (!inner) return false;
    if (normal(inner) === wanted) return true;
    return Boolean(initials && inner.startsWith(initials + ' ') && normal(inner.slice(initials.length)) === wanted);
  });
}

function bankDescription(statement) {
  const reference = statement.reference || '';
  const [year, month, day] = String(statement.date).split('-');
  const monthLabel = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][Number(month) - 1];
  const stamp = /^NB\d{8,16}\((\d{2}[A-Z]{3}\d{2})\)$/i.exec(reference)?.[1]?.toUpperCase();
  const description = statement.description || '';
  if (stamp && stamp === day + monthLabel + year.slice(-2) &&
      !description.toUpperCase().includes(reference.toUpperCase())) {
    return [description,reference].filter(Boolean).join('\n');
  }
  return description;
}

async function prepareCombined(pool, orgId, body, options = {}) {
  const selectedList = Array.isArray(body?.candidates) ? body.candidates : [];
  if (selectedList.length < 2 || selectedList.length > 5 ||
      selectedList.some(c => !c || c.kind !== 'invoice' || typeof c.id !== 'string' || !/^\d{1,20}$/.test(c.id))) {
    fail('Select two or more verified invoices for a combined review.', 400);
  }
  const current = await (options.lookup || browser.lookup)(pool, orgId, body, options);
  if (Object.values(current.source_status).some(s => s !== 'ok')) fail('Financial sources are incomplete. Refresh before preparing a fill.');
  const matched = selectedList.map(sel => {
    const hits = current.candidates.filter(c => c.kind === 'invoice' && c.id === sel.id && c.combined_group === true);
    if (hits.length !== 1) fail('This combined invoice match is no longer available. Look up the bank line again.');
    return hits[0];
  });
  const statement = current.identity.statement;
  if (statement.direction !== 'received') fail('Combined invoice autofill is only supported for received payments.');
  const sumMinor = matched.reduce((acc, c) => acc + Number(c.outstanding_minor || 0), 0);
  if (sumMinor !== statement.amount_minor) fail('The combined invoice balances no longer equal this bank amount.');
  const tenantNames = new Set(matched.map(c => normal(c.tenant_name)).filter(Boolean));
  if (tenantNames.size !== 1) fail('Combined invoices must belong to one named tenant.');
  const contactName = matched[0].tenant_name;
  const query = body.contact_query == null ? contactName : body.contact_query;
  if (typeof query !== 'string' || query.trim().length < 2 || query.length > 100) fail('Contact search must be 2–100 characters.', 400);

  const [invRows] = await pool.execute(
    `SELECT CAST(id AS CHAR) AS id, invoice_code, note FROM invoice
      WHERE org_id = ? AND deleted_at IS NULL AND id IN (${matched.map(() => '?').join(',')})`,
    [orgId, ...matched.map(c => c.id)]
  );
  const noteById = new Map(invRows.map(r => [r.id, String(r.note || '').trim().replace(/\s+/g, ' ')]));
  if (noteById.size !== matched.length) fail('One of the invoices changed. Look up the bank line again.');

  const codes = matched.map(c => c.code);
  const combinedReference = codes.join(' + ').slice(0, 255);
  const invoiceWhere = codes.map(code => 'InvoiceNumber==' + JSON.stringify(code)).join(' OR ');
  const bankRefs = [...new Set([...codes, combinedReference])];
  const bankFilter = bankRefs.map(ref => 'Reference==' + JSON.stringify(ref)).join(' OR ');

  const remote = options.getRemote || xero.xeroApiGet;
  const controller = new AbortController();
  const reviewStartedAt = performance.now();
  const pending = new Map();
  let failure;
  const get = async (pool, org, path, params) => {
    const startedAt = performance.now();
    const request = { endpoint: path, stage: 'authorization', token_state: 'checking' };
    pending.set(path, request);
    try {
      return await remote(pool, org, path, params, {
        signal: controller.signal,
        timeoutMs: 12000,
        onTokenState: state => { request.token_state = state; },
        onRequestStart: () => { request.stage = 'xero_api'; },
      });
    } catch (error) {
      failure ??= { ...request, elapsed_ms: Math.round(performance.now() - startedAt), ...upstreamFailure(error) };
      throw error;
    } finally {
      pending.delete(path);
    }
  };
  const list = (response, key) => {
    if (!Array.isArray(response?.[key])) {
      failure = { endpoint: '/' + key, stage: 'response_shape' };
      throw new Error('Xero review settings are unavailable.');
    }
    return response[key];
  };
  let timer;
  try {
    const responses = await Promise.race([Promise.all([
      get(pool, orgId, '/Accounts', {}),
      get(pool, orgId, '/TaxRates', {}),
      get(pool, orgId, '/TrackingCategories', { includeArchived: false }),
      get(pool, orgId, '/Contacts', { searchTerm: query.trim(), page: 1, pageSize: 100 }),
      get(pool, orgId, '/Invoices', { where: invoiceWhere }),
      get(pool, orgId, '/BankTransactions', { where: bankFilter }),
    ]), new Promise((_, reject) => {
      timer = setTimeout(() => {
        failure = { stage: 'deadline', pending: Array.from(pending.values()) };
        reject(new Error('Xero review deadline exceeded'));
      }, 12000);
    })]);
    const existingInvoices = list(responses[4], 'Invoices')
      .filter(i => codes.includes(i.InvoiceNumber) && !['DELETED', 'VOIDED'].includes(i.Status));
    const existingBank = list(responses[5], 'BankTransactions').filter(b =>
      b.Status !== 'DELETED' &&
      String(b.BankAccount?.AccountID || '').replace(/-/g, '').toLowerCase() === current.identity.xero_account_id &&
      bankRefs.includes(b.Reference)
    );
    if (existingInvoices.length || existingBank.length) {
      return {
        identity: current.identity, expires_at: current.expires_at, path: 'find_and_match',
        candidate: matched[0], candidates: matched, reference: combinedReference,
        financial_writes: false, existing_xero_entry: true,
      };
    }
    const accounts = list(responses[0], 'Accounts').filter(a => uuid(a.AccountID) && a.Status === 'ACTIVE' && a.Type !== 'BANK' && a.Code && a.Name)
      .map(a => ({ id: a.AccountID, code: String(a.Code), name: a.Name, tax_type: a.TaxType || null }));
    const taxes = list(responses[1], 'TaxRates').filter(t => t.Status === 'ACTIVE' && t.TaxType && t.Name)
      .map(t => ({ id: t.TaxType, name: t.Name, rate: Number(t.EffectiveRate) })).filter(t => Number.isFinite(t.rate));
    const tracking = list(responses[2], 'TrackingCategories').filter(t => t.Status === 'ACTIVE' && uuid(t.TrackingCategoryID) && t.Name)
      .map(t => ({ id: t.TrackingCategoryID, name: t.Name, options: (t.Options || []).filter(o => o.Status === 'ACTIVE' && uuid(o.TrackingOptionID) && o.Name).map(o => ({ id: o.TrackingOptionID, name: o.Name })) }));
    const contacts = list(responses[3], 'Contacts').filter(c => uuid(c.ContactID) && c.ContactStatus === 'ACTIVE' && c.Name)
      .map(c => ({ id: c.ContactID, name: c.Name }));
    const uniqueNames = items => items.filter(a => items.filter(b => normal(b.name) === normal(a.name)).length === 1);
    const safeContacts = contacts.length < 100 ? uniqueNames(contacts) : [];
    const safeAccounts = uniqueNames(accounts);
    const safeTaxes = uniqueNames(taxes);
    const sameName = safeContacts.filter(c => normal(c.name) === normal(contactName));
    const property = tracking.filter(t => normal(t.name) === 'property');
    const propertyCategoryId = property.length === 1 ? property[0].id : null;

    const lines = matched.map(cand => {
      const note = noteById.get(cand.id) || '';
      const lineDesc = [cand.code, note || [cand.tenant_name, cand.property_name, cand.unit_name].filter(Boolean).join(' · ')].filter(Boolean).join(' ').slice(0, 1000);
      const propertyOptions = property.length === 1 ? matchingPropertyOptions(property[0].options, cand.property_name) : [];
      return {
        invoice_id: cand.id,
        code: cand.code,
        category: cand.category,
        property_name: cand.property_name,
        unit_name: cand.unit_name,
        amount_minor: cand.outstanding_minor,
        description: lineDesc,
        property_category_id: propertyCategoryId,
        property_option_id: propertyOptions.length === 1 ? propertyOptions[0].id : null,
      };
    });

    return {
      identity: current.identity,
      expires_at: current.expires_at,
      path: 'create_details_combined',
      candidate: matched[0],
      candidates: matched,
      fields: {
        date: statement.date,
        reference: combinedReference,
        description: combinedReference,
        amount_minor: statement.amount_minor,
        currency: statement.currency,
      },
      lines,
      catalogue: {
        accounts: safeAccounts,
        taxes: safeTaxes,
        tracking: tracking.map(t => ({ ...t, options: uniqueNames(t.options) })),
        contacts: safeContacts,
      },
      defaults: {
        contact_id: sameName.length === 1 ? sameName[0].id : null,
        property_category_id: propertyCategoryId,
        property_option_id: lines[0]?.property_option_id || null,
      },
      identity_verified: matched.every(c => ['combined_invoice_receipt', 'combined_invoice_name'].includes(c.match_basis)),
      attachment_source: 'staff_selected_file',
      financial_writes: false,
      notices: [
        `Combined payment split across ${matched.length} Tenafy invoices (${codes.join(' + ')}). Review every line item and property before saving.`,
      ],
    };
  } catch (error) {
    if (error.reviewError && !failure) throw error;
    const errorId = randomUUID();
    console.warn('[xero-fill-review-combined] ' + JSON.stringify({
      error_id: errorId,
      review_elapsed_ms: Math.round(performance.now() - reviewStartedAt),
      ...(failure ?? { stage: 'processing' }),
    }));
    const message = failure?.stage === 'deadline'
      ? 'Xero review settings timed out. Retry shortly.'
      : 'Could not load verified Xero contacts and settings. Retry.';
    fail(message + ' Error ID: ' + errorId, 503);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function prepare(pool,orgId,body,options={}) {
  if (Array.isArray(body?.candidates) && body.candidates.length >= 2) {
    return prepareCombined(pool, orgId, body, options);
  }
  const selected=body?.candidate;
  if(!selected || !['invoice','accounting','utility'].includes(selected.kind) || typeof selected.id!=='string' || !/^\d{1,20}$/.test(selected.id)) fail('Select an invoice, utility expense or existing Xero entry to review.',400);
  const current=await (options.lookup||browser.lookup)(pool,orgId,body,options);
  if(Object.values(current.source_status).some(s=>s!=='ok')) fail('Financial sources are incomplete. Refresh before preparing a fill.');
  const matches=current.candidates.filter(c=>c.kind===selected.kind&&c.id===selected.id);
  if(matches.length!==1) fail('This match is no longer available. Look up the bank line again.');
  const candidate=matches[0];
  if(candidate.kind==='accounting') {
    if(!candidate.xero_transaction_id) fail('This accounting entry needs manual review; do not create it again.');
    return {identity:current.identity,expires_at:current.expires_at,path:'find_and_match',candidate,
      reference:candidate.transaction_code||'',xero_transaction_id:candidate.xero_transaction_id,financial_writes:false};
  }
  const utility=candidate.kind==='utility';
  if (!utility && candidate.outstanding_minor !== current.identity.statement.amount_minor) {
    fail('The invoice balance differs from this bank line. Review the allocation before using Xero.');
  }
  const contactName=utility ? candidate.contact_name : candidate.tenant_name;
  if(!contactName || !candidate.code) fail('This match needs a named contact and reference before filling.');
  const query=body.contact_query==null?contactName:body.contact_query;
  if(typeof query!=='string'||query.trim().length<2||query.length>100) fail('Contact search must be 2–100 characters.',400);
  const statement=current.identity.statement;
  let reference=utility ? 'UTIL-'+statement.id_suffix : candidate.code;
  let description=utility ? [candidate.property_name,candidate.code,candidate.coding.number].join(' · ') :
    [candidate.code,candidate.tenant_name,candidate.property_name,candidate.unit_name].filter(Boolean).join(' · ');
  const draftNotices=[];
  const bankText=utility ? [...new Set([statement.reference, statement.description].filter(Boolean))].join('\n') : bankDescription(statement);
  if(!utility && statement.direction==='received'){
    const [[invoice]]=await pool.execute(
      'SELECT note FROM invoice WHERE id=? AND org_id=? AND invoice_code=? AND deleted_at IS NULL',
      [candidate.id,orgId,candidate.code]
    );
    if(!invoice) fail('The invoice changed. Look up the bank line again.');
    const note=String(invoice.note || '').trim().replace(/\s+/g,' ');
    if(/\b(?:rent|rental)\b/i.test(candidate.category || '')){
      const rentReference=[candidate.code,note].filter(Boolean).join(' ');
      if(rentReference.length<=255) reference=rentReference;
      else draftNotices.push('The invoice notes are too long for the Xero Reference. Review a short reference before filling.');
      if(!note) draftNotices.push('No rent period is recorded in the Tenafy invoice notes. Check the reference before filling.');
      description=rentReference;
      if(!bankText) draftNotices.push('Check Xero’s statement Description and add the bank text if available.');
    } else if (note) {
      const withNote=[description,note].filter(Boolean).join('\n');
      if([withNote,bankText].filter(Boolean).join('\n').length<=1000) description=withNote;
      else draftNotices.push('The invoice notes are too long for the Xero Description. Review them in Tenafy before filling.');
    }
  }
  description=[description,bankText].filter(Boolean).join('\n');
  const bankReferences=[...new Set([candidate.code,reference])];
  const bankFilter=utility ? `Date == DateTime(${statement.date.split('-').map(Number).join(',')}) && Type == "SPEND"` :
    bankReferences.map(ref=>'Reference=='+JSON.stringify(ref)).join(' OR ');
  const remote=options.getRemote||xero.xeroApiGet;
  const controller=new AbortController();
  const reviewStartedAt = performance.now();
  const pending = new Map();
  let failure;
  const get = async (pool, org, path, params) => {
    const startedAt = performance.now();
    const request = { endpoint: path, stage: 'authorization', token_state: 'checking' };
    pending.set(path, request);
    try {
      return await remote(pool, org, path, params, {
        signal: controller.signal,
        timeoutMs: 12000,
        onTokenState: state => { request.token_state = state; },
        onRequestStart: () => { request.stage = 'xero_api'; },
      });
    } catch (error) {
      failure ??= { ...request, elapsed_ms: Math.round(performance.now() - startedAt), ...upstreamFailure(error) };
      throw error;
    } finally {
      pending.delete(path);
    }
  };
  const list = (response, key) => {
    if (!Array.isArray(response?.[key])) {
      failure = { endpoint: '/' + key, stage: 'response_shape' };
      throw new Error('Xero review settings are unavailable.');
    }
    return response[key];
  };
  let timer;
  try {
    const responses=await Promise.race([Promise.all([
      get(pool,orgId,'/Accounts',{}),get(pool,orgId,'/TaxRates',{}),
      get(pool,orgId,'/TrackingCategories',{includeArchived:false}),
      get(pool,orgId,'/Contacts',{searchTerm:query.trim(),page:1,pageSize:100}),
      ...(utility ? [] : [get(pool,orgId,'/Invoices',{where:'InvoiceNumber=='+JSON.stringify(candidate.code)})]),
      get(pool,orgId,'/BankTransactions',{where:bankFilter}),
    ]),new Promise((_,reject)=>{timer=setTimeout(()=>{
      failure = { stage: 'deadline', pending: Array.from(pending.values()) };
      reject(new Error('Xero review deadline exceeded'));
    },12000);})]);
    const existingInvoices=utility ? [] : list(responses[4],'Invoices')
      .filter(i=>i.InvoiceNumber===candidate.code&&!['DELETED','VOIDED'].includes(i.Status));
    const bankTransactions=list(responses.at(-1),'BankTransactions');
    if(utility&&bankTransactions.length>=100)fail('Too many same-date Xero transactions to rule out an existing expense.');
    const existingBank=bankTransactions.filter(b=>{
      if(b.Status==='DELETED'||String(b.BankAccount?.AccountID||'').replace(/-/g,'').toLowerCase()!==current.identity.xero_account_id)return false;
      if(!utility)return bankReferences.includes(b.Reference);
      if(b.Reference===reference)return true;
      if(b.Type!=='SPEND'||browser.decimalMinor(String(b.Total??'').replace(/^-/,'').trim(),2)!==statement.amount_minor)return false;
      const notes=[b.Reference,...(b.LineItems||[]).map(line=>line?.Description)].join(' ');
      return numberTokens(notes).includes(candidate.coding.number) ||
        String(b.Contact?.ContactID||'').toLowerCase()===candidate.coding.contactId;
    });
    if (utility && (existingBank.length > 1 || (existingBank.length === 1 && !existingBank[0].Reference))) {
      fail('A possible existing utility expense needs manual Find & Match review in Xero.');
    }
    if(existingInvoices.length||existingBank.length)return {identity:current.identity,expires_at:current.expires_at,path:'find_and_match',candidate,
      reference:utility?existingBank[0].Reference:candidate.code,financial_writes:false,existing_xero_entry:true};
    const accounts=list(responses[0],'Accounts').filter(a=>uuid(a.AccountID)&&a.Status==='ACTIVE'&&a.Type!=='BANK'&&a.Code&&a.Name)
      .map(a=>({id:a.AccountID,code:String(a.Code),name:a.Name,tax_type:a.TaxType||null}));
    const taxes=list(responses[1],'TaxRates').filter(t=>t.Status==='ACTIVE'&&t.TaxType&&t.Name)
      .map(t=>({id:t.TaxType,name:t.Name,rate:Number(t.EffectiveRate)})).filter(t=>Number.isFinite(t.rate));
    const tracking=list(responses[2],'TrackingCategories').filter(t=>t.Status==='ACTIVE'&&uuid(t.TrackingCategoryID)&&t.Name)
      .map(t=>({id:t.TrackingCategoryID,name:t.Name,options:(t.Options||[]).filter(o=>o.Status==='ACTIVE'&&uuid(o.TrackingOptionID)&&o.Name).map(o=>({id:o.TrackingOptionID,name:o.Name}))}));
    const contacts=list(responses[3],'Contacts').filter(c=>uuid(c.ContactID)&&c.ContactStatus==='ACTIVE'&&c.Name)
      .map(c=>({id:c.ContactID,name:c.Name}));
    // API IDs identify records. Duplicate display names require manual handling:
    // current browser widgets cannot always expose those IDs when committing.
    const uniqueNames=items=>items.filter(a=>items.filter(b=>normal(b.name)===normal(a.name)).length===1);
    const safeContacts=contacts.length<100?uniqueNames(contacts):[], safeAccounts=uniqueNames(accounts),safeTaxes=uniqueNames(taxes);
    if (utility) {
      const match=candidate.coding;
      const contact=safeContacts.find(entry=>entry.id.toLowerCase()===match.contactId);
      const account=safeAccounts.find(entry=>entry.code===match.accountCode);
      const tax=safeTaxes.find(entry=>entry.id===match.taxType);
      const utilityTracking=match.tracking.map(entry=>{
        const categories=tracking.filter(item=>normal(item.name)===normal(entry.name));
        const category=categories.length===1 ? categories[0] : null;
        const option=category && uniqueNames(category.options).find(item=>normal(item.name)===normal(entry.option));
        return option ? {category,option} : null;
      });
      if(!contact||!account||!tax||utilityTracking.some(entry=>!entry))fail('The historical utility coding no longer matches active Xero settings.');
      return {identity:current.identity,expires_at:current.expires_at,path:'create_details',candidate,
        fields:{date:statement.date,reference,description,amount_minor:statement.amount_minor,currency:statement.currency},
        catalogue:{contacts:[contact],accounts:[account],taxes:[tax],
          tracking:utilityTracking.map(({category,option})=>({id:category.id,name:category.name,options:[option]}))},
        defaults:{contact_id:contact.id,account_id:account.id,tax_id:tax.id,
          tracking:Object.fromEntries(utilityTracking.map(({category,option})=>[category.id,option.id]))},
        identity_verified:candidate.history_count>=2,financial_writes:false};
    }
    const sameName=safeContacts.filter(c=>normal(c.name)===normal(candidate.tenant_name));
    const property=tracking.filter(t=>normal(t.name)==='property');
    const propertyOptions=property.length===1?matchingPropertyOptions(property[0].options,candidate.property_name):[];
    if (candidate.match_basis === 'bank_reference_receipt') {
      draftNotices.push('Matched by bank reference, currency and amount via Switchboard payment slip (bank payer name differed). Review before saving.');
    }
    return {identity:current.identity,expires_at:current.expires_at,path:'create_details',candidate,
      fields:{date:statement.date,reference,description,amount_minor:statement.amount_minor,currency:statement.currency},
      catalogue:{accounts:safeAccounts,taxes:safeTaxes,tracking:tracking.map(t=>({...t,options:uniqueNames(t.options)})),contacts:safeContacts},
      defaults:{contact_id:sameName.length===1?sameName[0].id:null,property_category_id:property.length===1?property[0].id:null,property_option_id:propertyOptions.length===1?propertyOptions[0].id:null},
      identity_verified:['name','name_and_reference','reference','bank_reference_receipt'].includes(candidate.match_basis || current.matching?.mode),
      attachment_source:'staff_selected_file',financial_writes:false,
      notices:[...draftNotices,'Choose the account and tax treatment explicitly. Existing Xero transactions must use Find & Match.','Select the original receipt from the Switchboard slip review or attach the original file in Xero.','The extension fills an unsaved form only. Staff click Save Transaction and final reconciliation.']};
  } catch (error) {
    if (error.reviewError && !failure) throw error;
    const errorId = randomUUID();
    // Only fixed endpoint names, known statuses and timings are safe to record.
    console.warn('[xero-fill-review] ' + JSON.stringify({
      error_id: errorId,
      review_elapsed_ms: Math.round(performance.now() - reviewStartedAt),
      ...(failure ?? { stage: 'processing' }),
    }));
    const message = failure?.stage === 'deadline'
      ? 'Xero review settings timed out. Retry shortly.'
      : 'Could not load verified Xero contacts and settings. Retry.';
    fail(message + ' Error ID: ' + errorId, 503);
  }
  finally {clearTimeout(timer);controller.abort();}
}
module.exports={prepare,previewAllocation};
