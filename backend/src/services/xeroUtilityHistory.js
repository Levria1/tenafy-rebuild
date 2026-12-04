const PROVIDERS = {
  hk_electric: { name: 'HK Electric', digits: 10, pattern: /\b(?:hong\s+kong|h\s*\.?\s*k\s*\.?)\s*electric(?:\b|ity\b)/i },
  clp: { name: 'CLP', digits: 11, pattern: /\b(?:clp(?:\s+power)?|china\s+light\s+(?:and|&)\s+power)\b/i },
};
const BANK_REF = /(?:^|\/)EREF\/([0-9]{10,11})(?![0-9A-Za-z])/gi;
const numberTokens = value => [...String(value || '').matchAll(/(?<![A-Za-z0-9])[0-9]{10,11}(?![A-Za-z0-9])/g)].map(match => match[0]);
const namesIn = value => Object.keys(PROVIDERS).filter(key => PROVIDERS[key].pattern.test(String(value || '')));
const clean = value => typeof value === 'string' ? value.trim() : '';
const uuid = value => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value || '');

function statementHint(statement) {
  if (statement.direction !== 'spent' || statement.currency !== 'HKD') return null;
  const fields = [statement.payee, statement.reference, statement.description].filter(Boolean).join(' ');
  const providers = namesIn(fields);
  if (providers.length > 1) return { providers, accounts: [] };
  const accounts = providers.length
    ? numberTokens(fields).filter(number => number.length === PROVIDERS[providers[0]].digits)
    : [...fields.matchAll(BANK_REF)].map(match => match[1]);
  return providers.length || accounts.length ? { providers, accounts: [...new Set(accounts)] } : null;
}

function historicalCoding(row, hint) {
  let transaction;
  try { transaction = typeof row.raw_payload === 'string' ? JSON.parse(row.raw_payload) : row.raw_payload; }
  catch { return null; }
  if (transaction?.Type !== 'SPEND' || transaction.Status !== 'AUTHORISED') return null;
  const contact = transaction.Contact;
  const lines = Array.isArray(transaction.LineItems) ? transaction.LineItems : [];
  const descriptions = lines.map(line => line?.Description);
  const providers = namesIn([row.contact_name, contact?.Name, ...descriptions].join(' '));
  if (providers.length !== 1 || (hint.providers.length && !hint.providers.includes(providers[0]))) return null;
  const provider = providers[0];
  const tokens = new Set(numberTokens([row.reference, row.description, transaction.Reference, ...descriptions].join(' ')));
  const accounts = hint.accounts.filter(number => number.length === PROVIDERS[provider].digits && tokens.has(number));
  if (!accounts.length) return null;
  if (lines.length !== 1 || !lines[0]) return { conflict: true };
  const [line] = lines;
  const tracking = (Array.isArray(line.Tracking) ? line.Tracking : []).map(entry => ({
    name: clean(entry?.Name), option: clean(entry?.Option),
  })).sort((a,b) => a.name.localeCompare(b.name));
  const property = tracking.find(entry => entry.name.toLowerCase() === 'property');
  const contactName = clean(contact?.Name || row.contact_name);
  const accountCode = clean(line.AccountCode);
  const taxType = clean(line.TaxType);
  if (accounts.length !== 1 || !uuid(contact?.ContactID) || !contactName || !accountCode || !taxType ||
      !property?.option || tracking.some(entry => !entry.name || !entry.option) ||
      new Set(tracking.map(entry => entry.name.toLowerCase())).size !== tracking.length) {
    return { conflict: true };
  }
  return { provider, number: accounts[0], contactId: contact.ContactID.toLowerCase(), contactName,
    accountCode, taxType, tracking, propertyName: property.option };
}

async function lookup(pool, orgId, accountId, statement, hint) {
  if (!hint.accounts.length || hint.accounts.length > 4) return { status: 'no_account' };
  const formattedId = accountId.replace(/^(........)(....)(....)(....)/,'$1-$2-$3-$4-');
  const matchText = hint.accounts.map(() => '(reference LIKE ? OR description LIKE ?)').join(' OR ');
  const [rows] = await pool.execute(`SELECT CAST(id AS CHAR) AS id,
      DATE_FORMAT(transaction_date,'%Y-%m-%d') AS payment_date, contact_name, reference, description, raw_payload
    FROM xero_pending_reconciliation
    WHERE org_id=? AND xero_account_id IN (?,?) AND currency_code='HKD' AND amount<0
      AND transaction_date>=DATE_SUB(?, INTERVAL 18 MONTH) AND transaction_date<?
      AND (status='approved' OR JSON_UNQUOTE(JSON_EXTRACT(raw_payload,'$.IsReconciled'))='true')
      AND (${matchText})
    ORDER BY transaction_date DESC,id DESC LIMIT 41`,
  [orgId,accountId,formattedId,statement.date,statement.date,...hint.accounts.flatMap(number => [`%${number}%`,`%${number}%`])]);
  if (rows.length > 40) return { status: 'conflict' };
  let match;
  const dates = new Set();
  for (const row of rows) {
    const coding = historicalCoding(row,hint);
    if (!coding) continue;
    if (coding.conflict) return { status: 'conflict' };
    if (match && JSON.stringify(match.coding) !== JSON.stringify(coding)) return { status: 'conflict' };
    match ||= { id: row.id, date: row.payment_date, coding };
    dates.add(row.payment_date);
  }
  if (!match) return { status: 'no_history' };
  const { coding } = match;
  return { status: 'match', candidate: {
    id: String(match.id), kind: 'utility', code: PROVIDERS[coding.provider].name, category: 'Utilities',
    contact_name: coding.contactName, property_name: coding.propertyName, payment_date: match.date,
    history_count: dates.size, coding, match_basis: 'utility_account', review_path: 'create_review',
    reasons: ['Exact utility account in the same Xero bank history', `Matching coding on ${dates.size} prior payment date(s)`],
  } };
}

module.exports = { statementHint, lookup, numberTokens };
