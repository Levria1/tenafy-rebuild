const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const w = require('../src/services/stampingWorkflow');
const { buildStampingXml } = require('../src/services/stampingXml');
const { validateCertificate } = require('../src/services/stampingCertificate');
const secret = 'synthetic-stamping-test-secret-at-least-32-characters';
const { payload, certificatePdf } = require('../test-support/stamping');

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
  for(const [from,to] of [['preparing','submission_pending'],['review_ready','stamped'],['payment_pending','preparing'],['uncertain','ready'],['stamped','payment_pending']]) {
    assert.throws(()=>w.transition({status:from},to),e=>e.status===409);
  }
  assert.deepEqual(w.transition({status:'review_ready'},'submission_pending'),{status:'submission_pending'});
  assert.throws(()=>w.transition({status:'submission_pending'},'payment_pending',{instrument_reference:'----'}));
  assert.deepEqual(w.transition({status:'preparing'},'review_ready',{amount_due:'570'}),{status:'review_ready',amount_due:'570.00'});
});

test('review edits preserve document identity, remove stale estimates and do not invent a short-contract exemption',()=>{
  const base=payload();base.duty_estimate={duty:570};base.rent.monthly_rent=19000;
  const reviewed=w.reviewedPayload(base,{term:{start:'2026-12-01',end:'2026-12-14'},rent:{field:'total',amount:8000}});
  assert.equal(reviewed.request_id,'500');assert.equal(reviewed.term.end,'2026-12-14');
  assert.equal(reviewed.payment_method,'online');assert.equal(reviewed.duty_estimate,null);
  assert.deepEqual(reviewed.rent,{field:'total',amount:'8000'});assert.deepEqual(w.validatePayload(reviewed),[]);
  for(const field of ['request_id','lease_id','signed_pdf_url','password','tin'])assert.throws(()=>w.reviewedPayload(base,{[field]:'forged'}));
  assert.throws(()=>w.reviewedPayload(base,{landlord:{source:'forged'}}));
  assert.throws(()=>w.reviewedPayload(base,{tenants:[{english_name:'A',id_no:'X1234',id_type:'passport',role:'forged'}]}));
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
