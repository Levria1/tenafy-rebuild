// IRD tenancy DTD + official OpenOffice export filter (retrieved 2026-11-18).
// https://www.ird.gov.hk/eng/tax/bulkta.htm — no spreadsheet executable is used.
const { StampingError, validatePayload } = require('./stampingWorkflow');
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const tag = (key, value) => `<${key}>${esc(value)}</${key}>`;
function lines(text, sizes, label) {
  let remaining = String(text || '').replace(/\s+/g, ' ').trim();
  if (/[^\x20-\x7e]/.test(remaining)) throw new StampingError(`${label}: English XML fields need review; use the single application for other scripts.`);
  const out = sizes.map(size => {
    if (remaining.length <= size) { const s = remaining; remaining = ''; return s; }
    let end = remaining.lastIndexOf(' ', size); if (end < 1) end = size;
    const s = remaining.slice(0, end); remaining = remaining.slice(end).trim(); return s;
  });
  if (remaining) throw new StampingError(`${label} is too long for the IRD upload fields.`);
  return out;
}
function dateFields(prefix, date) {
  const [year, month, day] = date.split('-');
  return tag(`${prefix}_DD`, day) + tag(`${prefix}_MM`, month) + tag(`${prefix}_YY`, year);
}
function names(prefix, name) { return lines(name, [40, 40, 40], 'Party name').map((line, i) => tag(`${prefix}_L${i + 1}`, line)).join(''); }
function party(kind, role, name, idType, number, address) {
  const id = String(number).replace(/[\s()]/g, '').toUpperCase();
  let xml = tag('PARTY_TYPE', role) + tag('ID_TYPE', idType) + tag('PERSON_BUS_IND', idType === 'B' ? 'B' : 'P');
  xml += tag('ID', idType === 'H' ? id.slice(0, -1) : id);
  if (idType === 'H') xml += tag('ID_CD', id.slice(-1));
  xml += tag('BUS_INCORP_PLACE', idType === 'P' ? 'O' : 'H') + tag('CORR_ADDR_TYPE', 'I');
  xml += names('ENGLISH_NAME', name);
  if (idType === 'P') xml += lines(address, [30, 30, 30, 30, 30], 'Correspondence address').map((line, i) => tag(`CORR_ADDR_L${i + 1}`, line)).join('');
  return `<${kind}>${xml}</${kind}>`;
}
function buildStampingXml(p) {
  const errors = validatePayload(p); if (errors.length) throw new StampingError(errors.join('; '));
  if (!['H', 'K', 'N'].includes(p.address.area_code)) throw new StampingError('Choose Hong Kong, Kowloon or New Territories before XML export.');
  const a = p.address;
  const address = [a.flat && `Flat ${a.flat}`, a.floor && `${a.floor}/F`, a.block && `Block ${a.block}`, a.building, a.estate, a.street, a.district].filter(Boolean).join(', ');
  const addressLines = lines(address, [30, 30, 30, 30, 27], 'Property address');
  let xml = dateFields('EXEC_DATE', p.signed_on) + tag('DUP_NUM', p.duplicates);
  xml += '<ENGLISH_ADDRESS>' + tag('PTY_ADDR_IND', '2') + addressLines.map((line, i) => tag(`PTY_ADDR_L${i + 1}`, line)).join('') + tag('PTY_AREA_CODE', a.area_code) + '</ENGLISH_ADDRESS>';
  xml += tag('TERM_LEASE', 'C') + dateFields('LEASE_STR_DATE', p.term.start) + dateFields('LEASE_END_DATE', p.term.end);
  xml += tag('RENT_TYPE', p.rent.field === 'monthly' ? 'M' : 'T') + tag('RENT_AMT', Number(p.rent.amount).toFixed(2));
  xml += '<PARTICULARS_INFO>' + party('LANDLORD_INFO', 'LL', p.landlord.english_name, 'B', p.landlord.br_no.replace(/[\s-]/g, ''), address);
  for (const t of p.tenants) xml += party('TENANT_INFO', 'LT', t.english_name, { hkid: 'H', passport: 'P', business_registration: 'B' }[t.id_type], t.id_type === 'business_registration' ? t.id_no.replace(/[\s-]/g, '') : t.id_no, t.correspondence_address || address);
  xml += '</PARTICULARS_INFO>' + names('APP_ENG_NAME', p.applicant_name);
  xml += tag('APP_CAPACITY', { landlord: 'LL', tenant: 'LT', agent: 'RA' }[p.applicant_capacity]);
  return '<?xml version="1.0" encoding="UTF-8"?>\n<TENANCY_AGREEMENTS version="1.0"><TENANCY_AGREEMENT>' + xml + '</TENANCY_AGREEMENT></TENANCY_AGREEMENTS>';
}
module.exports = { buildStampingXml };
