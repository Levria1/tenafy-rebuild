const { traceAmounts } = require('./paymentMatchService');
const { personOrCompanyName } = require('../utils/personName');
const history = require('./switchboardHistorySearch');
const bankCatalog = require('./xeroBankCatalog');
const identity = require('../utils/xeroStatementIdentity');
const utilityHistory = require('./xeroUtilityHistory');

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const UUID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const configuredScopes = value => String(value || '').split(',').map(entry=>entry.trim()).filter(Boolean);
function normalizeAccountId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) fail('A valid Xero bank-account ID is required.');
  return value.replace(/-/g, '').toLowerCase();
}
function slug(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) fail('A verified Xero UI organisation slug is required.');
  return value;
}
function currencyDigits(code) {
  if (!Intl.supportedValuesOf('currency').includes(code)) fail('Unsupported currency.');
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits;
  // Tenafy's existing ledger stores amounts at two decimal places.
  if (digits > 2) fail('This currency needs more decimal places than the Tenafy ledger supports.');
  return digits;
}
function decimalMinor(value, digits) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!match || (match[2]?.slice(digits) || '').replace(/0/g, '')) return null;
  const n = BigInt(match[1]) * (10n ** BigInt(digits)) + BigInt((match[2] || '').slice(0, digits).padEnd(digits, '0') || '0');
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}
function validateStatement(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('statement is required.');
  const { id_suffix, date, direction, currency, amount_minor } = input;
  if (typeof id_suffix !== 'string' || !/^[0-9a-f]{32}$/i.test(id_suffix)) fail('A statement-line suffix is required.');
  const dateValue = typeof date === 'string' ? new Date(date + 'T00:00:00Z') : new Date(NaN);
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(dateValue.getTime()) || dateValue.toISOString().slice(0, 10) !== date) fail('Use a valid YYYY-MM-DD statement date.');
  if (!['received', 'spent'].includes(direction)) fail('direction must be received or spent.');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) fail('An explicit currency code is required.');
  const digits = currencyDigits(currency);
  if (!Number.isSafeInteger(amount_minor) || amount_minor <= 0 || amount_minor > 99999999999999) fail('amount_minor must be a positive, bounded integer.');
  const text = key => {
    if (input[key] == null) return '';
    if (typeof input[key] !== 'string' || input[key].length > 1000) fail(`${key} must be text of at most 1000 characters.`);
    return input[key].trim();
  };
  if(input.identity_incomplete != null && typeof input.identity_incomplete !== 'boolean') fail('identity_incomplete must be boolean.');
  const base = String(amount_minor).padStart(digits + 1, '0');
  const amount = digits ? base.slice(0, -digits) + '.' + base.slice(-digits) : base;
  return { id_suffix: id_suffix.toLowerCase(), date, direction, currency, amount_minor, amount, digits,
    reference: text('reference'), description: text('description'), payee: text('payee'), identity_incomplete:input.identity_incomplete===true };
}

async function resolveMapping(pool, orgId, uiSlug, accountId, statement, options = {}) {
  const [[binding]] = await pool.execute(`SELECT b.ui_org_slug, b.xero_tenant_id, c.xero_tenant_id AS connected_tenant_id
    FROM xero_browser_binding b JOIN xero_connection c ON c.org_id=b.org_id WHERE b.org_id=?`, [orgId]);
  if (!binding || binding.ui_org_slug !== uiSlug || binding.xero_tenant_id !== binding.connected_tenant_id) fail('Xero UI organisation mapping is missing or no longer matches the connection.', 409);
  const [maps] = await pool.execute(`SELECT m.id, m.tenafy_account_setting_id, m.bank_account_id, ba.currency
    FROM xero_account_map m
    LEFT JOIN bank_account ba ON ba.id=m.bank_account_id AND ba.org_id=m.org_id AND ba.deleted_at IS NULL AND ba.status=1
    JOIN account_setting ac ON ac.id=m.tenafy_account_setting_id AND ac.org_id=m.org_id AND ac.enabled=b'1'
    WHERE m.org_id=? AND m.ignored=0 AND (m.bank_account_id IS NULL OR ba.id IS NOT NULL) AND LOWER(REPLACE(m.xero_account_id,'-',''))=?`, [orgId, accountId]);
  if (maps.length !== 1) fail('Configure one active, unambiguous Xero bank-account mapping first.', 409);
  const mapping = maps[0];
  if (mapping.bank_account_id == null) {
    const catalogue = await (options.getCatalog || bankCatalog.getCatalog)(pool, orgId);
    const account = catalogue.accounts.find(a => a.xero_account_id === accountId);
    if (catalogue.org_id !== String(orgId) || catalogue.ui_org_slug !== uiSlug || !account || account.account_setting_id !== String(mapping.tenafy_account_setting_id)) fail('Bank catalogue no longer agrees with the enabled ledger mapping.', 409);
    mapping.currency = account.currency;
  }
  if (String(mapping.currency || '').trim().toUpperCase() !== statement.currency) fail('Statement currency does not match the configured bank currency.', 409);
  const [currencies] = await pool.execute(`SELECT c.id,c.detail,b.currency_code AS bound_currency_code
    FROM currency c LEFT JOIN xero_browser_currency_binding b ON b.org_id=c.org_id AND b.currency_id=c.id
    WHERE c.org_id=?`, [orgId]);
  const matches = currencies.filter(c => {
    try {
      const detail = typeof c.detail === 'string' ? JSON.parse(c.detail) : c.detail;
      if (detail?.code && c.bound_currency_code && detail.code !== c.bound_currency_code) return false;
      return (detail?.code || c.bound_currency_code) === statement.currency;
    }
    catch { return false; }
  });
  if (matches.length !== 1) fail('Configure one unambiguous Tenafy currency record for this bank.', 409);
  const key = `${orgId}:${accountId}`;
  const propertyPrefix = key + ':';
  const fixedPropertyIds = [...new Set(configuredScopes(process.env.XERO_BROWSER_FIXED_PROPERTY_SCOPES)
    .filter(entry=>entry.startsWith(propertyPrefix)).map(entry=>entry.slice(propertyPrefix.length)))];
  if (fixedPropertyIds.some(id=>!/^\d{1,20}$/.test(id))) fail('The fixed property scope for this bank is invalid.', 503);
  return { ...mapping, currency_id: String(matches[0].id), bank_account_id: mapping.bank_account_id == null ? null : String(mapping.bank_account_id), xero_account_id: accountId,
    account_setting_id: String(mapping.tenafy_account_setting_id),
    fixed_property_ids: fixedPropertyIds,
    all_properties_incoming: !fixedPropertyIds.length && configuredScopes(process.env.XERO_BROWSER_ALL_PROPERTIES_INCOMING).includes(key) };
}

function propertyScopeFor(mapping, statement) {
  if (mapping.fixed_property_ids?.length) {
    return { sql: `p.id IN (${mapping.fixed_property_ids.map(()=>'?').join(',')})`, params: mapping.fixed_property_ids };
  }
  const bank = mapping.bank_account_id;
  if (mapping.all_properties_incoming && statement.direction === 'received') return { sql: '1=1', params: [] };
  if (bank != null) return { sql: `p.bank_account_id=?`, params: [bank] };
  return { sql: `EXISTS (SELECT 1 FROM accounting bank_history
    WHERE bank_history.org_id=p.org_id AND bank_history.property_id=p.id AND bank_history.deleted_at IS NULL
      AND bank_history.account_setting_id=? AND UPPER(TRIM(bank_history.currency_type))=?)`,
    params: [mapping.account_setting_id,statement.currency] };
}

function rentUnitHint(description) {
  const match = /^(?:(?:January|February|March|April|May|June|July|August|September|October|November|December|Monthly) )?rent\s*[-–:]\s*([\p{L}][\p{L}\p{N} .'-]{1,79})\s+([0-9]{1,4}[A-Z]{1,3})$/iu.exec(String(description || '').trim());
  return match ? [match[1].trim(),match[2]] : null;
}

function wiseShortNameHint(policy, statement) {
  if (policy.mode !== 'name' || !policy.payee || !statement.reference) return null;
  const hint = rentUnitHint(statement.reference);
  const description = /^received money from (.+?) with reference (.+)$/iu.exec(statement.description.replace(/\s+/g,' '));
  const words = policy.payee.trim().split(/\s+/);
  if (!hint || !description || words.length !== 2 ||
      description[1].toLowerCase() !== policy.payee.toLowerCase() ||
      description[2].toLowerCase() !== statement.reference.replace(/\s+/g,' ').toLowerCase()) return null;
  if (words.some(word => !/^\p{L}[\p{L}\p{M}'’-]+$/u.test(word))) return null;
  return [...hint,...words];
}

function processorDepositHint(policy, statement) {
  if (policy.mode !== 'name_and_reference' || statement.direction !== 'received' ||
      !identity.isPaymentProcessor(policy.payee) || policy.references.length !== 1) return null;
  const match = statement.description.match(/\/REMI\/Deposit\s+(?:Flat|Unit)\s+(\d{1,4}[A-Z]{0,3})\s+(LEA[\s#:-]*\d+)\s*(?=\/|$)/i);
  return match && identity.normal(match[2]) === policy.references[0] ? match[1] : null;
}

function sourcesFor(mapping, statement) {
  const { bank_account_id: bank, account_setting_id: account, currency_id: currency } = mapping;
  const wide = mapping.all_properties_incoming && statement.direction === 'received';
  const property = propertyScopeFor(mapping,statement);
  const previousScope = propertyScopeFor({...mapping,all_properties_incoming:false},statement);
  const policy = identity.identityFor(statement);
  const names = identity.tenantNameColumns();
  const paid = `(SELECT COALESCE(SUM(al.amount),0) FROM accounting_line al
    JOIN accounting a ON a.id=al.accounting_id AND a.org_id=i.org_id AND a.deleted_at IS NULL
    WHERE al.invoice_code=i.invoice_code AND al.deleted_at IS NULL)`;
  return {
    async fetchInvoices(pool, orgId, row) {
      const hint = wide && !policy.payee && !policy.references.length &&
        ['identity_unreadable','amount_only'].includes(policy.mode) && rentUnitHint(statement.description);
      // An account that accepts every property must never produce amount-only invoice leads.
      if (wide && policy.mode === 'amount_only' && !hint) return [];
      const unitSql = "LOWER(TRIM(p.display_name))=LOWER(?) AND LOWER(TRIM(u.name))=LOWER(?) AND LOWER(c.name) REGEXP '(^|[[:space:]])rent(al)?([[:space:]]|$)'";
      const primaryGate = hint ? {sql:unitSql,params:hint} : identity.identitySql(policy,{
        names, references:['i.invoice_code'],
        partialName:"CASE WHEN COALESCE(t.type,0)<>1 THEN CONCAT_WS(' ',t.first_name,t.middle_name,t.last_name) END",
      });
      const additionalGate = !hint && policy.payee ? identity.identitySql(policy,{
        names: identity.tenantNameColumns('at'),
        references:['i.invoice_code'],
        partialName:"CASE WHEN COALESCE(at.type,0)<>1 THEN CONCAT_WS(' ',at.first_name,at.middle_name,at.last_name) END",
      }) : null;
      const gate = additionalGate && additionalGate.sql && additionalGate.sql !== '1=0'
        ? {
          sql: `((${primaryGate.sql}) OR (i.leasing_id IS NOT NULL AND EXISTS (SELECT 1 FROM leasing_additional_tenant lat JOIN tenant at ON at.id=lat.tenant_id AND at.org_id=i.org_id AND at.deleted_at IS NULL WHERE lat.leasing_id=i.leasing_id AND (${additionalGate.sql}))))`,
          params: [...primaryGate.params, ...additionalGate.params],
        }
        : primaryGate;
      const load = async (filter, unique) => {
        const [rows] = await pool.execute(`SELECT i.id, i.invoice_code, i.amount, i.amount-${paid} AS outstanding,
        DATE_FORMAT(i.due_on,'%Y-%m-%d') AS due_on, DATEDIFF(i.due_on,?) AS days_from_date,
        i.leasing_id,
        t.first_name,t.middle_name,t.last_name,t.company_name,t.type, u.name AS unit_name,
        p.display_name AS property_name, c.name AS category
        FROM invoice i
        JOIN property p ON p.id=i.property_id AND p.org_id=i.org_id AND p.deleted_at IS NULL AND ${property.sql}
        LEFT JOIN unit u ON u.id=i.unit_id AND u.property_id=p.id
        LEFT JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id AND t.deleted_at IS NULL
        LEFT JOIN category_setting c ON c.id=i.category AND c.org_id=i.org_id
        WHERE i.org_id=? AND i.deleted_at IS NULL AND i.status IN (0,2) AND i.currency_id=? AND i.type=? AND i.amount=?
          AND NOT EXISTS (SELECT 1 FROM accounting_line other_line
            JOIN accounting other_payment ON other_payment.id=other_line.accounting_id
              AND other_payment.org_id=i.org_id AND other_payment.deleted_at IS NULL
            WHERE other_line.invoice_code=i.invoice_code AND other_line.deleted_at IS NULL
              AND (other_payment.currency_id IS NULL OR other_payment.currency_id<>i.currency_id
                OR other_payment.currency_type IS NULL OR UPPER(TRIM(other_payment.currency_type))<>?))
          AND ${filter.sql}
        HAVING outstanding${unique ? '=' : '>='}? ORDER BY ABS(days_from_date),i.id LIMIT ${unique ? 2 : 10}`,
        [row.date, ...property.params, orgId, currency, row.direction === 'received' ? 0 : 1,
          statement.amount, statement.currency, ...filter.params, statement.amount]);
        return unique && rows.length !== 1 ? [] : rows;
      };
      const wise = wide && wiseShortNameHint(policy,statement);
      const matchingGate = wise ? {sql:`(${gate.sql}) AND ${unitSql}`,params:[...gate.params,...wise.slice(0,2)]} : gate;
      let rows = await load(matchingGate,Boolean(hint));
      const short = !rows.length && wise;
      if (short) rows = await load({
        sql:`${unitSql} AND COALESCE(t.type,0)<>1 AND TRIM(t.first_name) REGEXP '[[:space:]]'
          AND LOWER(SUBSTRING_INDEX(REGEXP_REPLACE(TRIM(t.first_name),'[[:space:]]+',' '),' ',1))=LOWER(?)
          AND LOWER(TRIM(t.last_name))=LOWER(?)`,
        params:short,
      },true);
      const depositUnit = !rows.length && processorDepositHint(policy,statement);
      if (depositUnit) {
        rows = await load({
          sql:`LOWER(TRIM(u.name)) IN (LOWER(?),LOWER(CONCAT('Flat ',?)),LOWER(CONCAT('Unit ',?)))
            AND LOWER(c.name) REGEXP '(^|[[:space:]])deposit([[:space:]]|$)'
            AND EXISTS (SELECT 1 FROM leasing l WHERE l.id=i.leasing_id AND l.deleted_at IS NULL
              AND l.tenant_id=i.tenant_id AND l.unit_id=i.unit_id AND REGEXP_LIKE(l.lease_no,?,'i'))`,
          params:[depositUnit,depositUnit,depositUnit,policy.reference_pattern],
        },true);
      }
      const extraNamesByLease = new Map();
      const matchedLeaseIds = [...new Set(rows.map(r => r.leasing_id).filter(Boolean).map(String))];
      if (matchedLeaseIds.length) {
        try {
          const [addRows] = await pool.execute(
            `SELECT CAST(lat.leasing_id AS CHAR) AS leasing_id, at.first_name, at.middle_name, at.last_name, at.company_name, at.type
               FROM leasing_additional_tenant lat
               JOIN tenant at ON at.id=lat.tenant_id AND at.org_id=? AND at.deleted_at IS NULL
              WHERE lat.leasing_id IN (${matchedLeaseIds.map(()=>'?').join(',')})`,
            [orgId, ...matchedLeaseIds]
          );
          for (const a of addRows) {
            const list = extraNamesByLease.get(a.leasing_id) || [];
            list.push(...identity.candidateNames(a));
            extraNamesByLease.set(a.leasing_id, list);
          }
        } catch { /* Optional when leasing_additional_tenant is absent in minimal mocks. */ }
      }
      return rows.map(r => ({ ...(hint ? {_property_unit:true} : {}),
        ...(depositUnit ? {_lease_deposit_reference:true} : short ? {_wise_short_name:true} : {}),
        _identity_names:[...new Set([...identity.candidateNames(r), ...(extraNamesByLease.get(String(r.leasing_id || '')) || [])])], _identity_company:Number(r.type)===1, id: String(r.id), code: r.invoice_code, amount: Number(r.amount),
        outstanding_minor: decimalMinor(r.outstanding, statement.digits), due_on: r.due_on,
        tenant_name: personOrCompanyName(r) || null, unit_name: r.unit_name, property_name: r.property_name,
        category: r.category, days_from_date: r.days_from_date }));
    },
    async fetchLeases(pool, orgId, row) {
      const spent = row.direction === 'spent';
      const gate = identity.identitySql(policy,{names,references:['l.lease_no']});
      const [rows] = await pool.execute(`SELECT l.id,l.lease_no,l.amount,l.price,l.deposit,
        t.first_name,t.middle_name,t.last_name,t.company_name,t.type,u.name AS unit_name
        FROM leasing l JOIN unit u ON u.id=l.unit_id
        JOIN property p ON p.id=u.property_id AND p.org_id=? AND p.deleted_at IS NULL AND ${previousScope.sql}
        LEFT JOIN tenant t ON t.id=l.tenant_id AND t.org_id=p.org_id AND t.deleted_at IS NULL
        WHERE l.deleted_at IS NULL AND l.currency_id=? AND ${spent ? 'l.deposit=?' : '(l.amount=? OR l.price=? OR l.deposit=?)'}
          AND ${gate.sql}
        ORDER BY ABS(DATEDIFF(l.start_date,?)),l.id LIMIT 10`,
      [orgId, ...previousScope.params, currency, statement.amount, ...(!spent ? [statement.amount, statement.amount] : []), ...gate.params, row.date]);
      return rows.map(r => ({ _identity_names:identity.candidateNames(r), id: String(r.id), lease_no: r.lease_no, tenant_name: personOrCompanyName(r) || null,
        unit_name: r.unit_name, matched_field: Number(r.deposit) === row.amount ? 'deposit' : 'rent' }));
    },
    async fetchAccounting(pool, orgId, row) {
      const gate = identity.identitySql(policy,{names,references:['a.transaction_code','a.xero_transaction_id','a.note']});
      const scope = mapping.fixed_property_ids?.length ? property :
        bank != null ? {sql:'p.bank_account_id=?',params:[bank]} : {sql:'1=1',params:[]};
      const [rows] = await pool.execute(`SELECT a.id,a.xero_transaction_id,a.transaction_code,a.note,
        DATE_FORMAT(a.payment_date,'%Y-%m-%d') AS payment_date,
        t.first_name,t.middle_name,t.last_name,t.company_name,t.type,c.name AS category
        FROM accounting a
        JOIN property p ON p.id=a.property_id AND p.org_id=a.org_id AND p.deleted_at IS NULL AND ${scope.sql}
        LEFT JOIN tenant t ON t.id=a.tenant_id AND t.org_id=a.org_id AND t.deleted_at IS NULL
        LEFT JOIN category_setting c ON c.id=a.category AND c.org_id=a.org_id
        WHERE a.org_id=? AND a.deleted_at IS NULL AND a.account_setting_id=? AND a.currency_id=?
          AND UPPER(TRIM(a.currency_type))=? AND a.type=? AND a.amount=? AND ${gate.sql}
        ORDER BY ABS(DATEDIFF(a.payment_date,?)),a.id LIMIT 10`,
      [...scope.params, orgId, account, currency, statement.currency, row.direction === 'received' ? 0 : 1, statement.amount, ...gate.params, row.date]);
      return rows.map(r => ({ _identity_names:identity.candidateNames(r), _identity_reference:r.note, id: String(r.id), xero_transaction_id: r.xero_transaction_id || null,
        transaction_code: r.transaction_code, payment_date: r.payment_date, category: r.category,
        tenant_name: personOrCompanyName(r) || null, note: String(r.note || '').slice(0, 300) }));
    },
  };
}

async function copiedEvidence(pool, orgId, mapping, statement, options = {}) {
  return history.searchStoredHistory(pool, orgId, mapping, statement, options);
}

async function historyScope(options) {
  return options.getHistoryScope ? options.getHistoryScope() : { allowUnlinked: false, verification: 'linked_records_only' };
}

async function searchHistory(pool, orgId, body, options = {}) {
  if (body?.expected_org_id != null) {
    if (typeof body.expected_org_id !== 'string' || !/^\d{1,20}$/.test(body.expected_org_id)) fail('expected_org_id must be an organisation ID string.');
    if (body.expected_org_id !== String(orgId)) fail('The signed-in Tenafy organisation changed. Reconnect before searching.', 409);
  }
  const uiSlug = slug(body?.ui_org_slug), accountId = normalizeAccountId(body?.xero_account_id);
  const statement = validateStatement(body?.statement);
  const mapping = await resolveMapping(pool, orgId, uiSlug, accountId, statement, options);
  const evidence = await copiedEvidence(pool, orgId, mapping, statement, { scope: await historyScope(options), cursor: body?.cursor, lookbackDays: body?.lookback_days });
  return envelope(orgId, uiSlug, accountId, mapping, statement, { candidates: [], evidence, status: 'evidence', source_status: {} });
}

async function fetchOpenExactAmountInvoices(pool, orgId, mapping, statement) {
  const paid = `(SELECT COALESCE(SUM(al.amount),0) FROM accounting_line al
    JOIN accounting a ON a.id=al.accounting_id AND a.org_id=i.org_id AND a.deleted_at IS NULL
    WHERE al.invoice_code=i.invoice_code AND al.deleted_at IS NULL)`;
  const runScoped = async (scope) => {
    const [rows] = await pool.execute(
      `SELECT i.id, i.invoice_code, i.amount, i.amount-${paid} AS outstanding,
              DATE_FORMAT(i.due_on,'%Y-%m-%d') AS due_on, DATEDIFF(i.due_on,?) AS days_from_date,
              CAST(i.tenant_id AS CHAR) AS tenant_id, CAST(i.leasing_id AS CHAR) AS leasing_id,
              t.first_name, t.middle_name, t.last_name, t.company_name, t.type,
              t.email, t.secondary_email, t.phone, t.secondary_phone,
              u.name AS unit_name, p.display_name AS property_name, c.name AS category
         FROM invoice i
         JOIN property p ON p.id=i.property_id AND p.org_id=i.org_id AND p.deleted_at IS NULL AND ${scope.sql}
         LEFT JOIN unit u ON u.id=i.unit_id AND u.property_id=p.id
         LEFT JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id AND t.deleted_at IS NULL
         LEFT JOIN category_setting c ON c.id=i.category AND c.org_id=i.org_id
        WHERE i.org_id=? AND i.deleted_at IS NULL AND i.status IN (0,2)
          AND i.currency_id=? AND i.type=0 AND i.amount=?
          AND NOT EXISTS (SELECT 1 FROM accounting_line other_line
            JOIN accounting other_payment ON other_payment.id=other_line.accounting_id
              AND other_payment.org_id=i.org_id AND other_payment.deleted_at IS NULL
            WHERE other_line.invoice_code=i.invoice_code AND other_line.deleted_at IS NULL
              AND (other_payment.currency_id IS NULL OR other_payment.currency_id<>i.currency_id
                OR other_payment.currency_type IS NULL OR UPPER(TRIM(other_payment.currency_type))<>?))
        HAVING outstanding=?
        ORDER BY ABS(days_from_date), i.id
        LIMIT 12`,
      [statement.date, ...scope.params, orgId, mapping.currency_id, statement.amount, statement.currency, statement.amount]
    );
    return rows;
  };
  let rows = await runScoped(propertyScopeFor(mapping, statement));
  if (!rows.length && !mapping.all_properties_incoming && !mapping.fixed_property_ids?.length) {
    rows = await runScoped({ sql: '1=1', params: [] });
  }
  return rows;
}

function findCombinedSubsetForTenant(invoices, targetMinor) {
  const usable = invoices
    .filter(inv => Number.isSafeInteger(inv.outstanding_minor) && inv.outstanding_minor > 0 && inv.outstanding_minor < targetMinor)
    .slice(0, 12);
  if (usable.length < 2) return null;
  const subsets = [];
  const scoreSubset = list => {
    const sameLease = new Set(list.map(i => String(i.leasing_id || ''))).size === 1 ? 0 : 1;
    const avgDays = list.reduce((acc, i) => acc + Math.abs(Number(i.days_from_date || 0)), 0) / list.length;
    return sameLease * 100000 + list.length * 1000 + avgDays;
  };
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      if (usable[i].outstanding_minor + usable[j].outstanding_minor === targetMinor) {
        subsets.push([usable[i], usable[j]]);
      }
      for (let k = j + 1; k < usable.length; k++) {
        if (usable[i].outstanding_minor + usable[j].outstanding_minor + usable[k].outstanding_minor === targetMinor) {
          subsets.push([usable[i], usable[j], usable[k]]);
        }
      }
    }
  }
  if (!subsets.length) return null;
  subsets.sort((a, b) => scoreSubset(a) - scoreSubset(b));
  // Prefer the single cleanest same-lease / closest-date subset; reject if two
  // distinct same-length same-lease subsets tie identically on due dates.
  const best = subsets[0];
  if (subsets.length > 1) {
    const second = subsets[1];
    if (Math.abs(scoreSubset(best) - scoreSubset(second)) < 1) {
      // Allow deposit-before-rent tie-break if one subset includes deposit and the other doesn't.
      const hasDeposit = list => list.some(inv => /\bdeposit\b/i.test(String(inv.category || '')));
      if (hasDeposit(best) && !hasDeposit(second)) return best;
      if (hasDeposit(second) && !hasDeposit(best)) return second;
      return null;
    }
  }
  return best;
}

async function fetchOpenCombinedInvoiceGroups(pool, orgId, mapping, statement) {
  const paid = `(SELECT COALESCE(SUM(al.amount),0) FROM accounting_line al
    JOIN accounting a ON a.id=al.accounting_id AND a.org_id=i.org_id AND a.deleted_at IS NULL
    WHERE al.invoice_code=i.invoice_code AND al.deleted_at IS NULL)`;
  const runScoped = async (scope) => {
    const [rows] = await pool.execute(
      `SELECT i.id, i.invoice_code, i.amount, i.amount-${paid} AS outstanding,
              DATE_FORMAT(i.due_on,'%Y-%m-%d') AS due_on, DATEDIFF(i.due_on,?) AS days_from_date,
              CAST(i.tenant_id AS CHAR) AS tenant_id, CAST(i.leasing_id AS CHAR) AS leasing_id,
              t.first_name, t.middle_name, t.last_name, t.company_name, t.type,
              t.email, t.secondary_email, t.phone, t.secondary_phone,
              u.name AS unit_name, p.display_name AS property_name, c.name AS category
         FROM invoice i
         JOIN property p ON p.id=i.property_id AND p.org_id=i.org_id AND p.deleted_at IS NULL AND ${scope.sql}
         LEFT JOIN unit u ON u.id=i.unit_id AND u.property_id=p.id
         LEFT JOIN tenant t ON t.id=i.tenant_id AND t.org_id=i.org_id AND t.deleted_at IS NULL
         LEFT JOIN category_setting c ON c.id=i.category AND c.org_id=i.org_id
        WHERE i.org_id=? AND i.deleted_at IS NULL AND i.status IN (0,2)
          AND i.currency_id=? AND i.type=0 AND i.amount > 0 AND i.amount < ?
          AND NOT EXISTS (SELECT 1 FROM accounting_line other_line
            JOIN accounting other_payment ON other_payment.id=other_line.accounting_id
              AND other_payment.org_id=i.org_id AND other_payment.deleted_at IS NULL
            WHERE other_line.invoice_code=i.invoice_code AND other_line.deleted_at IS NULL
              AND (other_payment.currency_id IS NULL OR other_payment.currency_id<>i.currency_id
                OR other_payment.currency_type IS NULL OR UPPER(TRIM(other_payment.currency_type))<>?))
        HAVING outstanding > 0 AND outstanding < ?
        ORDER BY ABS(days_from_date), i.id
        LIMIT 150`,
      [statement.date, ...scope.params, orgId, mapping.currency_id, statement.amount, statement.currency, statement.amount]
    );
    return rows;
  };
  let rows = await runScoped(propertyScopeFor(mapping, statement));
  if (!rows.length && !mapping.all_properties_incoming && !mapping.fixed_property_ids?.length) {
    rows = await runScoped({ sql: '1=1', params: [] });
  }
  const byTenant = new Map();
  for (const r of rows) {
    const tid = String(r.tenant_id || '').trim();
    if (!tid) continue;
    const outMinor = decimalMinor(r.outstanding, statement.digits);
    if (!outMinor || outMinor >= statement.amount_minor) continue;
    const item = { ...r, id: String(r.id), outstanding_minor: outMinor };
    if (!byTenant.has(tid)) byTenant.set(tid, []);
    byTenant.get(tid).push(item);
  }
  const groups = [];
  for (const [tenantId, list] of byTenant.entries()) {
    if (list.length < 2) continue;
    const total = list.reduce((sum, i) => sum + i.outstanding_minor, 0);
    if (total < statement.amount_minor) continue;
    const subset = findCombinedSubsetForTenant(list, statement.amount_minor);
    if (!subset) continue;
    const first = subset[0];
    groups.push({
      tenant_id: tenantId,
      contact: {
        id: tenantId,
        first_name: first.first_name,
        middle_name: first.middle_name,
        last_name: first.last_name,
        company_name: first.company_name,
        type: first.type,
        email: first.email,
        secondary_email: first.secondary_email,
        phone: first.phone,
        secondary_phone: first.secondary_phone,
      },
      identity_names: identity.candidateNames(first),
      leaseIds: [...new Set(subset.map(i => i.leasing_id).filter(Boolean))],
      invoices: subset,
    });
  }
  return groups;
}

async function lookup(pool, orgId, body, options = {}) {
  if (body?.expected_org_id != null) {
    if (typeof body.expected_org_id !== 'string' || !/^\d{1,20}$/.test(body.expected_org_id)) fail('expected_org_id must be an organisation ID string.');
    if (body.expected_org_id !== String(orgId)) fail('The signed-in Tenafy organisation changed. Reconnect before looking up payments.', 409);
  }
  const uiSlug = slug(body?.ui_org_slug), accountId = normalizeAccountId(body?.xero_account_id);
  const statement = validateStatement(body?.statement);
  const mapping = await resolveMapping(pool, orgId, uiSlug, accountId, statement, options);
  const utilityHint = utilityHistory.statementHint(statement);
  if (utilityHint) {
    const utility = await utilityHistory.lookup(pool,orgId,accountId,statement,utilityHint)
      .catch(() => ({status:'unavailable'}));
    if (utilityHint.providers.length || ['match','conflict'].includes(utility.status)) {
      const messages = {
        match:'Utility coding comes from past Xero payments. This draft uses the current bank amount.',
        no_account:'Find the exact HK Electric or CLP utility account number in the bank details.',
        no_history:'No previous payment with that utility account was found in this Xero bank history.',
        conflict:'Past utility payments have conflicting or incomplete coding. Review the expense manually.',
        unavailable:'Tenafy could not read the utility payment history. Retry before filling.',
      };
      return envelope(orgId,uiSlug,accountId,mapping,statement,{
        candidates:utility.candidate ? [utility.candidate] : [], utility_history:utility.status,
        status:utility.candidate ? 'leads' : utility.status==='unavailable' ? 'unavailable' : 'no_financial_lead',
        source_status:{utility_history:utility.status==='unavailable' ? 'unavailable' : 'ok'},
        notices:[messages[utility.status]],
      });
    }
  }
  const [traced, evidence, slips] = await Promise.all([
    traceAmounts({ pool, orgId, taneChat: null }, [{ amount: Number(statement.amount), date: statement.date, direction: statement.direction }],
      { sources: sourcesFor(mapping, statement) }),
    historyScope(options).then(scope => copiedEvidence(pool, orgId, mapping, statement, { scope })).catch(() => ({ hits: [], unavailable: true, search_scope: 'retained_tenafy_history' })),
    options.findSlips?.(mapping,statement).then(items => ({ items })).catch(() => ({ unavailable: true, items: [] })),
  ]);
  const trace = traced.rows[0];
  const policy = identity.identityFor(statement);
  let candidates = [
    ...trace.invoices.map(c => ({ ...c, kind: 'invoice', review_path: 'create_review' })),
    ...trace.leases.map(c => ({ ...c, kind: 'lease', review_path: 'staff_review' })),
    ...trace.accounting.map(c => ({ ...c, kind: 'accounting', review_path: c.xero_transaction_id ? 'find_and_match_review' : 'staff_review' })),
  ].filter(c=>c._property_unit || c._wise_short_name || c._lease_deposit_reference || identity.matchesCandidate(policy,c)).map(c=>{
    const {_identity_names,_identity_reference,_identity_company,_property_unit,_wise_short_name,_lease_deposit_reference,...publicCandidate}=c;
    if (_lease_deposit_reference) return {...publicCandidate,match_basis:'lease_deposit_reference',
      reasons:['bank memo names the exact lease and unit, with one open deposit invoice at the full balance; review before filling']};
    if (_property_unit) return {...publicCandidate,match_basis:'property_unit', review_path:'create_review',
      reasons:['exact property and unit, with one open invoice at this balance; confirm payer']};
    if (_wise_short_name) return {...publicCandidate,match_basis:'wise_short_name',
      reasons:['Wise sender given name and surname match the tenant, with one open rental invoice for this unit and balance; confirm payer']};
    const nameMatch = policy.payee ? identity.candidateNameMatch(policy,c) : null;
    const matchBasis = nameMatch === 'partial' ? (policy.references.length ? 'partial_name_and_reference' : 'partial_name')
      : nameMatch === 'remittance' ? (policy.references.length ? 'remittance_name_and_reference' : 'remittance_name') : policy.mode;
    const nameReason = nameMatch === 'partial' ? 'three or more full payer name words match; confirm the payer and invoice'
      : nameMatch === 'remittance' ? 'payer name words match remittance text' : 'payer/payee name matches';
    return {...publicCandidate,match_basis:matchBasis,reasons:[...c.reasons,...(policy.payee?[nameReason]:[]),...(policy.references.length?['reference matches']:[])]};
  }).sort((a, b) => Number(a.match_basis.startsWith('partial_')) - Number(b.match_basis.startsWith('partial_')) || b.score - a.score || a.id.localeCompare(b.id));
  const available = !mapping.all_properties_incoming && !mapping.fixed_property_ids.length && statement.direction==='received' &&
    candidates.length===0 && Object.values(trace.errors).every(value=>!value) &&
    ['name','reference','name_and_reference'].includes(policy.mode);
  let widened = false;
  if (body?.all_properties_fallback===true && available) {
    const scope = {...mapping,all_properties_incoming:true};
    widened = true;
    try {
      const invoices = await sourcesFor(scope,statement).fetchInvoices(pool,orgId,statement);
      const exact = [];
      const partial = [];
      for (const invoice of invoices) {
        if (invoice.outstanding_minor !== statement.amount_minor) continue;
        const candidate = {...invoice,kind:'invoice'};
        const nameMatch = policy.payee && identity.candidateNameMatch(policy,candidate);
        const referenceMatch = policy.references.includes(identity.normal(invoice.code));
        if (invoice._lease_deposit_reference || (identity.matchesCandidate(policy,candidate) && (nameMatch==='exact' || referenceMatch))) {
          exact.push(invoice);
        } else if (nameMatch==='partial' && identity.matchesCandidate(policy,candidate)) {
          partial.push(invoice);
        }
      }
      // The invoice query returns at most ten rows. A full page cannot
      // establish that a partial-name candidate is unique.
      const usePartial = !exact.length && partial.length===1 && invoices.length<10;
      candidates = (usePartial ? partial : exact).map(invoice=>{
        const {_identity_names,_identity_company,_property_unit,_wise_short_name,_lease_deposit_reference,...candidate}=invoice;
        return {...candidate,kind:'invoice',review_path:'create_review',match_basis:usePartial?'partial_name':'outside_bank_scope',
          reasons:[usePartial?'exact open balance and partial payer name · confirm the payer and invoice':
            'exact open balance and payer, invoice or lease reference · outside the bank’s usual properties']};
      });
    } catch {
      trace.errors.invoices = true;
    }
  }
  let bankRefReceipt = null;
  if (statement.direction === 'received' && candidates.length === 0 && !trace.errors.invoices && options.discoverByBankRef) {
    try {
      const openExact = await fetchOpenExactAmountInvoices(pool, orgId, mapping, statement);
      if (openExact.length) {
        const refMatch = await options.discoverByBankRef(statement, openExact);
        if (refMatch?.receipt) bankRefReceipt = refMatch.receipt;
        if (refMatch?.matched_invoice_ids?.length) {
          const matchedSet = new Set(refMatch.matched_invoice_ids.map(String));
          candidates = openExact.filter(r => matchedSet.has(String(r.id))).map(r => ({
            id: String(r.id),
            code: r.invoice_code,
            amount: Number(r.amount),
            outstanding_minor: decimalMinor(r.outstanding, statement.digits),
            due_on: r.due_on,
            tenant_name: personOrCompanyName(r) || null,
            unit_name: r.unit_name,
            property_name: r.property_name,
            category: r.category,
            days_from_date: r.days_from_date,
            score: 100,
            kind: 'invoice',
            review_path: 'create_review',
            match_basis: 'bank_reference_receipt',
            reasons: ['exact bank reference, currency and amount verified on Switchboard payment slip'],
          }));
        }
      }
    } catch { /* Bank-reference receipt fallback is best-effort. */ }
  }
  let combinedReceipt = null;
  if (statement.direction === 'received' && candidates.length === 0 && !trace.errors.invoices && options.discoverCombined) {
    try {
      const combinedGroups = await fetchOpenCombinedInvoiceGroups(pool, orgId, mapping, statement);
      if (combinedGroups.length) {
        const combinedMatch = await options.discoverCombined(statement, combinedGroups, policy);
        if (combinedMatch?.receipt) combinedReceipt = combinedMatch.receipt;
        if (combinedMatch?.matched_group?.invoices?.length >= 2) {
          const basis = combinedMatch.receipt ? 'combined_invoice_receipt' : 'combined_invoice_name';
          const reason = combinedMatch.receipt
            ? 'combined open invoices sum to exact bank amount and verified via Switchboard payment slip'
            : 'combined open invoices sum to exact bank amount and payer name matches';
          candidates = combinedMatch.matched_group.invoices.map(r => ({
            id: String(r.id),
            code: r.invoice_code,
            amount: Number(r.amount),
            outstanding_minor: r.outstanding_minor,
            due_on: r.due_on,
            tenant_name: personOrCompanyName(r) || null,
            unit_name: r.unit_name,
            property_name: r.property_name,
            category: r.category,
            days_from_date: r.days_from_date,
            score: 100,
            kind: 'invoice',
            review_path: 'create_review',
            match_basis: basis,
            combined_group: true,
            combined_total_minor: statement.amount_minor,
            reasons: [reason],
          }));
        }
      }
    } catch { /* Combined-invoice fallback is best-effort. */ }
  }
  const failures = Object.values(trace.errors).filter(Boolean).length;
  let receipts;
  if (bankRefReceipt || combinedReceipt) {
    receipts = { status: 'complete', items: [bankRefReceipt || combinedReceipt] };
  } else if (options.discoverReceipts && statement.direction === 'received' && !trace.errors.invoices) {
    receipts = await options.discoverReceipts(statement,candidates).catch(() => ({status:'unavailable',items:[]}));
  }
  return envelope(orgId, uiSlug, accountId, mapping, statement, { candidates, evidence, ...(slips ? { slips } : {}), ...(receipts ? { receipt_discovery:receipts } : {}), all_properties_available:available, all_properties_searched:widened, matching:{mode:policy.mode,payee:policy.payee,references:policy.references,amount_only_fallback:policy.mode==='amount_only'},
    status: failures === 3 ? 'unavailable' : failures ? 'partial' : candidates.length ? 'leads' : policy.mode !== 'amount_only' ? 'no_identity_match' : 'no_financial_lead',
    source_status: Object.fromEntries(Object.entries(trace.errors).map(([k, v]) => [k, v ? 'unavailable' : 'ok'])) });
}

function envelope(orgId, uiSlug, accountId, mapping, statement, result) {
  const issued = new Date();
  return {
    version: 1, proposal_key: `${orgId}:${accountId}:${statement.id_suffix}`,
    issued_at: issued.toISOString(), expires_at: new Date(issued.getTime() + 5 * 60000).toISOString(),
    identity: { org_id: String(orgId), ui_org_slug: uiSlug, xero_account_id: accountId, bank_account_id: mapping.bank_account_id,
      currency_id: mapping.currency_id, account_setting_id: mapping.account_setting_id, bank_scope: mapping.fixed_property_ids.length ? 'fixed_properties' :
        mapping.all_properties_incoming && statement.direction === 'received' ? 'all_properties_incoming' : mapping.bank_account_id == null ? 'ledger_history' : 'property_bank', statement: { id_suffix: statement.id_suffix, date: statement.date,
        direction: statement.direction, currency: statement.currency, amount_minor: statement.amount_minor, payee:statement.payee, reference:statement.reference, description:statement.description, identity_incomplete:statement.identity_incomplete } },
    ...result,
    ambiguity: result.candidates.length > 1 && !(result.candidates.every(c => c.combined_group === true)),
    capabilities: { read_only: true, live_autofill: false, final_confirmation: 'staff' },
    notices: result.notices || ['Scores rank leads; they are not probabilities or payment confirmation.',
      'Financial leads still require exact gross amounts in the mapped bank/currency; split and partial payments need review.',
      'Stored Switchboard text is searched in a six-day window ending on the bank date, expandable to thirty days or explicitly to all retained history, across authorised conversations.',
      'Switchboard history covers copied text. Imported and verified payment slips are shown separately when available.',
      'Messages are evidence to review, not payment or currency confirmation.',
      'Accounting history with missing or conflicting currency_type is excluded.',
      'Account/category, tracking and tax autofill mappings are not enabled.'],
  };
}

module.exports = { lookup, normalizeAccountId, validateStatement, decimalMinor, sourcesFor, copiedEvidence, searchHistory, slug, currencyDigits, resolveMapping, propertyScopeFor };
