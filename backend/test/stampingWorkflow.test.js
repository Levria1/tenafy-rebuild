const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const w = require('../src/services/stampingWorkflow');
const { buildStampingXml } = require('../src/services/stampingXml');
const { validateCertificate } = require('../src/services/stampingCertificate');
const secret = 'synthetic-stamping-test-secret-at-least-32-characters';
const { payload, certificatePdf, context } = require('../test-support/stamping');
const { loadSignedRequestContext } = require('../src/services/stampingContext');

test('the workstation uses the signed terms and reviewed area, registry address and corporate ID',()=>{
  const ctx=context('501');
  ctx.signedTemplateHtml="<p>By the Landlord Name: Fixture Company Business Registration Number: 12345678</p><p><strong>Landlord’s Registered Address</strong>: 1 Example Road</p>";
  ctx.lease.credits=1;
  ctx.tenants=[
    { first_name:'Current display name', signed_name:'Name on signed agreement', id_card:'Z9876543', id_type:'passport' },
    { company_name:'Example Corporate Tenant', type:1, id_card:'87654321', id_type:'other' },
  ];
  const draft=w.buildWorkstationPayload(ctx);
  assert.equal(draft.signed_pdf_url,'/api/stamping/requests/501/document');
  assert.equal(draft.address.area_code,'H');
  assert.equal(draft.landlord.correspondence_address,'1 Example Road');
  assert.equal(draft.tenants[0].english_name,'Name on signed agreement');
  assert.equal(draft.tenants[1].id_type,'business_registration');
  assert.equal(draft.rent.field,'total');
  assert.equal(draft.rent.amount,null);
  assert.ok(w.validateWorkstationPayload(draft).includes('Passport tenant correspondence address'));
  const reviewed=w.reviewedPayload(draft,{
    duplicates:0, applicant_capacity:'landlord', rent:{field:'total',amount:'225000'},
    tenants:draft.tenants.map(({english_name,id_type,id_no})=>({english_name,id_type,id_no,correspondence_address:'75 Test Street'})),
  });
  assert.deepEqual(w.validatePayload(reviewed),[]);
  assert.deepEqual(w.validateWorkstationPayload(reviewed), []);
  const longAdjusted = w.reviewedPayload(reviewed, { term: { end: '2028-11-30' } });
  assert.match(w.validateWorkstationPayload(longAdjusted).join(' '), /over one year/);
  assert.ok(w.validateWorkstationPayload({...reviewed,duplicates:1,applicant_capacity:'agent'}).length >= 2);
});

test('the signed request reads only its own signers and does not choose a current template for a missing historical version',async()=>{
  const calls=[];
  const pool={execute:async(sql,params)=>{
    calls.push(sql);
    if(sql.includes('f.id AS signed_file_id')){
      assert.deepEqual(params,['501','10','10']);
      assert.match(sql,/f\.org_id = sr\.org_id/);
      return [[{id:'501',lease_id:'400',property_id:'20',template_id:'300',template_version:2,signed_file_id:'901'}]];
    }
    if(sql.includes('FROM signature_party')){
      assert.deepEqual(params,['10','501']);
      assert.match(sql,/t\.org_id = sr\.org_id/);
      return [[{signer_name:'Signed fixture tenant',tenant_id:'101',id_type:'hkid'}]];
    }
    if(/lease_revision|lease_template/.test(sql))return [[]];
    throw Error('Unexpected query');
  }};
  const data=await loadSignedRequestContext(pool,'10','501');
  assert.equal(data.request.signed_file_id,'901');
  assert.equal(data.tenants[0].signed_name,'Signed fixture tenant');
  assert.equal(data.tenantSource,'signature_parties');
  assert.equal(data.missingSignedTemplate,true);
  assert.ok(!calls.some(sql=>/leasing_additional_tenant|property_lease_template/.test(sql)));
});

test('legacy signers get saved IDs only from an unambiguous participant on the same lease', async () => {
  const signer = { original_name: 'Fixture Tenant', signer_name: 'Name on signed agreement', signer_email: 'fixture@example.test' };
  let signers = [signer];
  let additional = [];
  const primary = {
    id: '501', lease_id: '400', property_id: '20', signed_file_id: '901',
    tenant_id: '101', first_name: 'Fixture', last_name: 'Tenant', email: 'fixture@example.test',
    id_card: 'TEST12345', id_type: 'passport', tenant_type: 0,
  };
  const pool = { execute: async (sql, params) => {
    if (sql.includes('f.id AS signed_file_id')) return [[primary]];
    if (sql.includes('FROM signature_party')) return [signers];
    if (sql.includes('FROM leasing_additional_tenant')) {
      assert.deepEqual(params, ['400', '10']);
      return [additional];
    }
    return [[]];
  } };
  const load = () => loadSignedRequestContext(pool, '10', '501');
  const matched = (await load()).tenants[0];
  assert.equal(matched.id, '101');
  assert.equal(matched.id_card, 'TEST12345');
  assert.equal(matched.id_type, 'passport');
  assert.equal(matched.signed_name, 'Name on signed agreement');

  signers = [{ ...signer, signer_email: 'different@example.test' }];
  assert.equal((await load()).tenants[0].id_card, undefined);
  signers = [{ ...signer, tenant_id: 'missing-profile' }];
  assert.equal((await load()).tenants[0].id_card, undefined);
  signers = [signer, signer];
  assert.ok((await load()).tenants.every(tenant => tenant.id_card === undefined));
  signers = [signer];
  additional = [{ id: '102', first_name: 'Fixture', last_name: 'Tenant', email: 'fixture@example.test' }];
  assert.equal((await load()).tenants[0].id_card, undefined);
});

test('stamping prefills the IRD area for known Tenafy locations and leaves unknown areas for review', () => {
  const ctx = context('501');
  const locations = [
    ['Sheung Wan', 'H'], ['Causeway Bay', 'H'], ['Central', 'H'], ['Wan Chai', 'H'],
    ['Central & Western', 'H'], ['Kowloon City', 'K'], ['Mong Kok', 'K'], ['Prince Edward', 'K'],
    ['Sha Tin', 'N'], ['Unknown area', null],
  ];
  for (const [district, area] of locations) {
    ctx.property.district = district;
    const draft = w.buildWorkstationPayload(ctx);
    assert.equal(draft.address.area_code, area, district);
    assert.equal(draft.warnings.some(warning => warning.code === 'area_required'), !area, district);
  }
});

test('launch and session capabilities cannot become staff login tokens or cross purpose',()=>{
  const launch=w.signCapability(secret,{orgId:'1',jobId:'2',purpose:'launch'},'5m');
  assert.equal(w.readCapability(secret,launch,'launch').orgId,'1');
  assert.throws(()=>jwt.verify(launch,secret));
  assert.throws(()=>w.readCapability(secret,launch,'session'),e=>e.status===401);
  assert.throws(()=>w.readCapability(secret,launch+'x','launch'),e=>e.status===401);
  const expired=w.signCapability(secret,{orgId:'1',jobId:'2',purpose:'launch'},-1);
  assert.throws(()=>w.readCapability(secret,expired,'launch'),e=>e.status===401);
  assert.throws(()=>w.signCapability('short',{orgId:'1',jobId:'2',purpose:'launch'},'5m'),e=>e.status===503);
});

test('states cannot skip review, restart a possibly submitted filing or claim stamped without a certificate',()=>{
  for(const [from,to] of [['preparing','submission_pending'],['review_ready','submission_pending'],['review_ready','stamped'],['payment_pending','preparing'],['uncertain','ready'],['stamped','payment_pending']]) {
    assert.throws(()=>w.transition({status:from},to),e=>e.status===409);
  }
  assert.throws(()=>w.transition({status:'submission_pending'},'payment_pending',{instrument_reference:'----'}));
  assert.deepEqual(w.transition({status:'preparing'},'review_ready',{amount_due:'570'}),{status:'review_ready',amount_due:'570.00'});
});

test('a confirmed draft is distinct from a save in progress and from filing', () => {
  const preparing = {status: 'preparing'};
  assert.throws(() => w.transition(preparing, 'draft_saved'), e => e.status === 409);
  const saving = w.transition(preparing, 'draft_saving', {amount_due: '570'});
  assert.deepEqual(saving, {status: 'draft_saving', amount_due: '570.00'});
  const saved = w.transition(saving, 'draft_saved');
  assert.deepEqual(saved, {status: 'draft_saved'});
  assert.equal(w.hasFilingRecord(saved), false);
  assert.equal(w.canRetryWithoutFiling(saved), false);
  assert.throws(() => w.transition(saved, 'draft_saving', {amount_due: '570'}), e => e.status === 409);
  assert.deepEqual(w.transition(saving, 'uncertain', {error_code: 'draft_save_confirmation_missing'}),
    {status: 'uncertain', error_code: 'draft_save_confirmation_missing'});
});

test('review edits preserve document identity, remove stale estimates and do not invent a short-contract exemption',()=>{
  const base=payload();base.duty_estimate={duty:570};base.rent.monthly_rent=19000;
  const reviewed=w.reviewedPayload(base,{term:{start:'2026-12-01',end:'2026-12-14'},rent:{field:'total',amount:8000}});
  assert.equal(reviewed.request_id,'500');assert.equal(reviewed.term.end,'2026-12-14');
  assert.equal(reviewed.payment_method,'online');assert.equal(reviewed.duty_estimate,null);
  assert.deepEqual(reviewed.rent,{field:'total',amount:'8000'});assert.deepEqual(w.validatePayload(reviewed),[]);
  assert.deepEqual(w.validateWorkstationPayload(reviewed),[]);
  for(const field of ['request_id','lease_id','signed_pdf_url','password','tin'])assert.throws(()=>w.reviewedPayload(base,{[field]:'forged'}));
  assert.throws(()=>w.reviewedPayload(base,{landlord:{source:'forged'}}));
  assert.throws(()=>w.reviewedPayload(base,{tenants:[{english_name:'A',id_no:'X1234',id_type:'passport',role:'forged'}]}));
});

test('short fixed monthly leases prefill total rent using the signed term and prorate the remainder',()=>{
  const ctx = context('501');
  ctx.request.term_end = '2027-03-01';
  ctx.request.term_start = '2027-01-30';
  ctx.request.term_stamp_end = '2027-02-28';
  ctx.lease.price = 8500;
  const draft = w.buildWorkstationPayload(ctx);
  assert.equal(draft.rent.field, 'total');
  // Jan 30 to Feb 27 is one clamped month. Feb 28 adds HK$280 in prorated rent.
  assert.equal(draft.rent.amount, 8780);
  assert.ok(!draft.warnings.some(warning => warning.code === 'total_rent_required'));

  ctx.lease.credits = 1;
  const adjusted = w.buildWorkstationPayload(ctx);
  assert.equal(adjusted.rent.amount, null);
  assert.ok(adjusted.warnings.some(warning => warning.code === 'total_rent_required'));

  const base = payload();
  for (const end of ['2027-01-01', '2027-11-30']) {
    const reviewed = w.reviewedPayload(base, { term: { end }, rent: { field: 'total', amount: '14999.50' } });
    assert.deepEqual(w.validateWorkstationPayload(reviewed), []);
    assert.match(buildStampingXml(reviewed), /<RENT_TYPE>T<\/RENT_TYPE><RENT_AMT>14999\.50<\/RENT_AMT>/);
    reviewed.rent.field = 'monthly';
    assert.ok(w.validateWorkstationPayload(reviewed).includes('Use total rent for a term not exceeding one year'));
  }
});

test('missing scans, illegal dates, IDs, parties and rent are preflight problems rather than guessed filings',()=>{
  assert.deepEqual(w.validatePayload(payload()),[]);
  for(const change of [p=>p.signed_on='2026-02-31',p=>p.signed_pdf_url=null,p=>p.tenants[0].id_type='other',p=>p.tenants[0].id_no='',p=>p.rent.amount=-1,p=>p.term.end='2025-01-01',p=>p.duplicates=4,p=>p.landlord.br_no='not-a-BR']){
    const p=payload();change(p);assert.ok(w.validatePayload(p).length);
  }
  const p=payload();p.tenants[0].id_type='hkid';p.tenants[0].id_no='A123456(3)';assert.deepEqual(w.validatePayload(p),[]);
  p.tenants[0].id_no='A123456(8)';assert.ok(w.validatePayload(p).includes('Valid tenant HKID'));
});

test('XML escapes text and uses official codes without truncating data or adding external entities',()=>{
  const xml=buildStampingXml(payload());
  assert.match(xml,/<RENT_TYPE>T<\/RENT_TYPE>/);assert.match(xml,/<PARTY_TYPE>LL<\/PARTY_TYPE>/);
  assert.match(xml,/<ID_TYPE>B<\/ID_TYPE>/);assert.match(xml,/Fixture &amp; Company/);assert.doesNotMatch(xml,/DOCTYPE|ENTITY/);
  const p=payload();p.address.area_code='';assert.throws(()=>buildStampingXml(p),/Choose Hong Kong/);
  p.address.area_code='H';p.landlord.english_name='X'.repeat(121);assert.throws(()=>buildStampingXml(p),/too long/);
});

test('certificate parses a real PDF, matches both references, and rejects receipts and empty-normalized references',async()=>{
  const pdf=await certificatePdf();
  await validateCertificate(pdf,'IRN1001','CERT1001');
  await assert.rejects(validateCertificate(pdf,'IRN9999','CERT1001'));
  await assert.rejects(validateCertificate(pdf,'----','----'));
  await assert.rejects(validateCertificate(Buffer.from('payment received'),'IRN1001','CERT1001'));
  const receipt=await PDFDocument.create();receipt.addPage().drawText('Payment receipt IRN1001 CERT1001');
  await assert.rejects(validateCertificate(Buffer.from(await receipt.save()),'IRN1001','CERT1001'));
});
