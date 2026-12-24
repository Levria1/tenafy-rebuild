const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { buildStampingPayload, computeTerm, isValidHkid } = require('./stampingPayload');

const newId = () => (BigInt(Date.now()) * 1000000n + BigInt(crypto.randomInt(1000000))).toString();
const hash = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const isIrdReference = value => typeof value === 'string' && /^[A-Za-z0-9-]{4,64}$/.test(value) && value.replace(/-/g, '').length >= 4;
class StampingError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
function tokenKey(secret) {
  if (!secret || secret.length < 32 || secret === 'tenafy-secret-key-change-in-production') {
    throw new StampingError('Stamping needs a configured JWT_SECRET of at least 32 characters.', 503);
  }
  // These signatures MUST NOT verify as staff or tenant login tokens.
  return crypto.createHmac('sha256', secret).update('tenafy/stamping-companion/v1').digest();
}
function signCapability(secret, { orgId, jobId, purpose }, expiresIn) {
  return jwt.sign({ orgId: String(orgId), jobId: String(jobId), purpose }, tokenKey(secret), {
    algorithm: 'HS256', audience: 'tenafy-stamping', issuer: 'tenafy', expiresIn, jwtid: crypto.randomUUID(),
  });
}
function readCapability(secret, token, purpose) {
  try {
    const value = jwt.verify(token, tokenKey(secret), { algorithms: ['HS256'], audience: 'tenafy-stamping', issuer: 'tenafy' });
    if (value.purpose !== purpose || !/^\d{1,20}$/.test(value.orgId) || !/^\d{1,20}$/.test(value.jobId)) throw Error();
    return value;
  } catch { throw new StampingError('Expired or invalid workstation authorisation.', 401); }
}
const ALLOWED = {
  ready: ['preparing'],
  preparing: ['review_ready', 'draft_saving', 'verification_required', 'failed', 'uncertain'],
  verification_required: ['preparing', 'review_ready', 'draft_saving', 'uncertain'],
  review_ready: [],
  draft_saving: ['draft_saved', 'uncertain'],
  draft_saved: [],
  submission_pending: ['uncertain'],
  payment_pending: ['uncertain'],
  uncertain: [], failed: [], stamped: [],
};
function transition(job, status, details = {}) {
  if (!Object.hasOwn(ALLOWED, status) || !(ALLOWED[job.status] || []).includes(status)) {
    throw new StampingError('This stamping step cannot be repeated. Check the existing application before trying again.', 409);
  }
  const next = { status };
  if (['review_ready', 'draft_saving'].includes(status)) {
    if (!/^\d{1,11}(\.\d{1,2})?$/.test(String(details.amount_due))) throw new StampingError('The amount calculated by IRD is required.');
    next.amount_due = Number(details.amount_due).toFixed(2);
  }
  if (['failed', 'uncertain'].includes(status)) {
    if (!/^[a-z_]{3,64}$/.test(details.error_code || '')) throw new StampingError('Use a diagnostic code, not portal content.');
    next.error_code = details.error_code;
  }
  return next;
}

const TEXT_FIELDS = {
  address: ['flat', 'floor', 'block', 'building', 'estate', 'street', 'district', 'district_code', 'area_code'],
  landlord: ['english_name', 'br_no', 'correspondence_address'],
  term: ['start', 'end'], rent: ['field', 'amount'],
};
const scalar = value => {
  if (value == null) return '';
  if (!['string', 'number'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) throw new StampingError('Stamping fields must be text or finite numbers.');
  return String(value).trim();
};
const districts = {
  H: ['h', 'hk', 'hong kong', 'hong kong island', 'central and western', 'central', 'sheung wan', 'wan chai', 'causeway bay', 'eastern', 'southern'],
  K: ['k', 'kl', 'kowloon', 'kowloon city', 'kwun tong', 'sham shui po', 'wong tai sin', 'yau tsim mong', 'mong kok', 'prince edward'],
  N: ['n', 'nt', 'new territories', 'islands', 'kwai tsing', 'north', 'sai kung', 'sha tin', 'tai po', 'tsuen wan', 'tuen mun', 'yuen long'],
};
const adjustedRent = p => p.warnings?.some(w => ['rent_changes_during_term', 'lease_has_credits'].includes(w.code));

function buildWorkstationPayload(ctx) {
  const p = buildStampingPayload(ctx);
  const warning = (code, message) => p.warnings.push({ code, message });
  p.signed_pdf_url = ctx.request.signed_file_id ? `/api/stamping/requests/${p.request_id}/document` : null;
  p.payment_method = 'online';
  p.applicant_name = p.landlord.english_name || '';
  const district = String(p.address.district || '').trim().toLowerCase().replace(/&/g, ' and ').replace(/\s+/g, ' ');
  p.address.area_code = Object.keys(districts).find(code => districts[code].includes(district)) || null;
  if (!p.address.area_code) warning('area_required', 'Choose the property area from the signed address.');
  if (ctx.missingSignedTemplate) {
    warning('signed_template_missing', 'The signed template version could not be found. Enter the landlord details from the signed PDF.');
  } else if (ctx.signedTemplateHtml) {
    const text = ctx.signedTemplateHtml.replace(/<\s*(?:br\b|\/(?:p|div|tr|td|li)\b)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ').replace(/&(?:amp|nbsp);/gi, entity => entity.toLowerCase() === '&amp;' ? '&' : ' ');
    const matches = [...text.matchAll(/Landlord(?:['’]|&(?:rsquo|apos);|&#39;)s[^\S\n]+Registered[^\S\n]+Address[^\S\n]*:?[ \t]*([^\n]{1,500})/gi)];
    const addresses = [...new Set(matches.map(match => match[1].trim())
      .filter(value => value && !/[{}:]/.test(value)))];
    if (addresses.length === 1) p.landlord.correspondence_address = addresses[0];
  }
  if (!p.landlord.correspondence_address) warning('landlord_address_review', 'Use the signed PDF to confirm the landlord’s registered address if the portal asks for it.');
  if (ctx.tenantSource === 'current_lease') {
    warning('tenant_source_review', 'This document has no linked tenant signers. Check every party against the signed PDF.');
  }
  p.tenants.forEach((tenant, index) => {
    const source = ctx.tenants[index];
    if (source.signed_name && Number(source.type) !== 1) tenant.english_name = source.signed_name;
    if (tenant.id_type === 'other' || (Number(source.type) === 1 && tenant.id_type_source === 'inferred')) {
      tenant.id_type = Number(source.type) === 1 && /^\d{8}$/.test(scalar(tenant.id_no).replace(/[\s-]/g, ''))
        ? 'business_registration' : null;
      warning('company_id_review_' + index, 'Check the tenant’s ID type against the signed agreement.');
    }
  });
  if (adjustedRent(p)) p.rent = { ...p.rent, field: 'total', amount: null };
  if (p.term.exceeds_one_year === false) {
    p.rent.field = 'total';
    if (p.rent.amount == null) warning('total_rent_required', 'Enter the total rent payable for the full term from the signed agreement.');
  }
  return p;
}

function validateWorkstationPayload(p) {
  const errors = validatePayload(p);
  if (!['H','K','N'].includes(p.address?.area_code)) errors.push('Property area (Hong Kong, Kowloon or New Territories)');
  if (p.duplicates !== 0) errors.push('The Windows helper supports originals only (0 duplicates)');
  if (p.applicant_capacity !== 'landlord') errors.push('The Windows helper supports Landlord as applicant');
  if (p.term?.exceeds_one_year === true && (p.rent?.field !== 'monthly' || adjustedRent(p))) {
    errors.push('For terms over one year, the Windows helper supports unadjusted monthly rent');
  } else if (p.term?.exceeds_one_year === false && p.rent?.field !== 'total') {
    errors.push('Enter total rent for the full signed term');
  }
  for (const tenant of p.tenants || []) {
    if (tenant.id_type === 'passport' && !scalar(tenant.correspondence_address)) errors.push('Passport tenant correspondence address');
    if (scalar(tenant.correspondence_address).length > 150) errors.push('Correspondence address up to 150 characters');
  }
  return [...new Set(errors)];
}
function reviewedPayload(base, edits) {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) throw new StampingError('Review the signed document details first.');
  const allowed = ['signed_on', 'duplicates', 'applicant_name', 'applicant_capacity', 'tenants', ...Object.keys(TEXT_FIELDS)];
  if (Object.keys(edits).some(key => !allowed.includes(key))) throw new StampingError('Unsupported stamping detail.');
  const p = JSON.parse(JSON.stringify(base));
  for (const key of ['signed_on', 'applicant_name', 'applicant_capacity']) if (edits[key] !== undefined) p[key] = scalar(edits[key]);
  if (edits.duplicates !== undefined) {
    if (!['number', 'string'].includes(typeof edits.duplicates) || !/^[0-3]$/.test(String(edits.duplicates))) throw new StampingError('Number of signed duplicates must be 0–3.');
    p.duplicates = Number(edits.duplicates);
  }
  for (const [section, keys] of Object.entries(TEXT_FIELDS)) {
    if (edits[section] === undefined) continue;
    if (!edits[section] || typeof edits[section] !== 'object' || Array.isArray(edits[section]) || Object.keys(edits[section]).some(k => !keys.includes(k))) {
      throw new StampingError('Unsupported stamping detail.');
    }
    for (const key of keys) if (edits[section][key] !== undefined) p[section][key] = scalar(edits[section][key]);
  }
  if (edits.tenants !== undefined) {
    if (!Array.isArray(edits.tenants) || edits.tenants.length < 1 || edits.tenants.length > 4) throw new StampingError('One to four tenants are supported.');
    p.tenants = edits.tenants.map(t => {
      if (!t || Object.keys(t).some(k => !['english_name', 'id_no', 'id_type', 'correspondence_address'].includes(k))) throw new StampingError('Unsupported tenant detail.');
      return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, scalar(v)]));
    });
  }
  p.payment_method = 'online';
  p.landlord.br_no = scalar(p.landlord.br_no).replace(/[\s-]/g, '');
  for (const tenant of p.tenants) {
    if (tenant.id_type === 'business_registration') tenant.id_no = scalar(tenant.id_no).replace(/[\s-]/g, '');
  }
  p.applicant_name = p.applicant_name || p.landlord.english_name || '';
  p.term = computeTerm({ term_start: p.term.start, term_end: p.term.end, term_stamp_end: p.term.end }, {}, []);
  p.rent = { field: p.rent.field, amount: p.rent.amount };
  p.duty_estimate = null; // IRD's assessed amount, not a stale pre-edit estimate, controls payment.
  return p;
}
function validDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
}
const hongKongDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Hong_Kong', dateStyle: 'short' });
const validRecordedDate = value => typeof value === 'string' && validDate(value)
  && value >= '1000-01-01' && value <= hongKongDate.format(new Date());
function validatePayload(p) {
  const errors = [];
  const requireText = (value, label) => {
    if (!scalar(value) || scalar(value).length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(scalar(value))) errors.push(label);
  };
  if (!validDate(p.signed_on)) errors.push('Signing date on the executed agreement');
  if (!validDate(p.term?.start) || !validDate(p.term?.end) || p.term.start > p.term.end) errors.push('Signed tenancy dates');
  if (!p.signed_pdf_url) errors.push('Signed contract PDF');
  if (!Number.isInteger(p.duplicates) || p.duplicates < 0 || p.duplicates > 3) errors.push('Number of signed duplicates (0–3)');
  requireText(p.address?.street, 'Street address');
  requireText(p.address?.district, 'District');
  requireText(p.landlord?.english_name, 'Landlord legal name');
  if (!/^\d{8}$/.test(scalar(p.landlord?.br_no).replace(/[\s-]/g, ''))) errors.push('Landlord eight-digit BR number');
  requireText(p.applicant_name, 'Applicant name');
  if (!['landlord', 'tenant', 'agent'].includes(p.applicant_capacity)) errors.push('Applicant capacity');
  if (!['monthly', 'total'].includes(p.rent?.field) || !/^\d{1,11}(\.\d{1,2})?$/.test(String(p.rent?.amount)) || Number(p.rent.amount) <= 0) errors.push('Contract rent and IRD rent basis');
  if (p.rent?.field === 'monthly' && !computeTerm({ term_start: p.term?.start, term_end: p.term?.end, term_stamp_end: p.term?.end }, {}, []).exceeds_one_year) errors.push('Use total rent for a term not exceeding one year');
  if (!p.tenants?.length || p.tenants.length > 4) errors.push('Tenant parties');
  for (const t of p.tenants || []) {
    requireText(t.english_name, 'Tenant legal name'); requireText(t.id_no, 'Tenant ID number');
    if (!['hkid', 'passport', 'business_registration'].includes(t.id_type)) errors.push('Tenant ID type');
    if (t.id_type === 'hkid' && !isValidHkid(t.id_no)) errors.push('Valid tenant HKID');
    if (t.id_type === 'passport' && !/^[A-Za-z0-9][A-Za-z0-9-]{2,29}$/.test(scalar(t.id_no))) errors.push('Tenant passport number');
    if (t.id_type === 'business_registration' && !/^\d{8}$/.test(scalar(t.id_no).replace(/[\s-]/g, ''))) errors.push('Tenant eight-digit BR number');
  }
  return [...new Set(errors)];
}
function hasFilingRecord(job) {
  return job.status === 'stamped' || Boolean(
    job.instrument_reference || job.submitted_on || job.paid_on || job.certificate_file_id || job.certificate_number || job.amount_paid != null
  );
}

function canRetryWithoutFiling(job) {
  return ['review_ready', 'uncertain'].includes(job.status) && !hasFilingRecord(job);
}

function publicJob(row) {
  if (!row) return null;
  const keys = ['id', 'org_id', 'request_id', 'signed_file_id', 'status', 'version', 'payload_hash', 'instrument_reference', 'submitted_on', 'paid_on', 'amount_due', 'certificate_number', 'amount_paid', 'certificate_file_id', 'error_code', 'created_at', 'updated_at'];
  return {
    ...Object.fromEntries(keys.map(k => [k, row[k] ?? null])),
    remote_queued: row.status === 'ready' && row.ticket_hash == null && Number(row.ticket_valid) === 1,
    filing_recorded: hasFilingRecord(row),
    can_retry_without_filing: canRetryWithoutFiling(row),
  };
}
module.exports = { newId, hash, isIrdReference, StampingError, signCapability, readCapability, transition, buildWorkstationPayload, reviewedPayload, validatePayload, validateWorkstationPayload, hasFilingRecord, canRetryWithoutFiling, publicJob, validRecordedDate };
