/** Run with STAMP_TEST_SOCKET pointing to a disposable local scratch MySQL. */
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const os=require('os');
const path=require('path');
const crypto=require('crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const express=require('express');
const mysql=require('mysql2/promise');
const {PDFDocument}=require('pdf-lib');
const {createStampingRouter}=require('../src/routes/stamping');
const {hash}=require('../src/services/stampingWorkflow');
const {payload,certificatePdf,context}=require('../test-support/stamping');
const secret='synthetic-stamping-integration-secret-32-characters';
const socket=process.env.STAMP_TEST_SOCKET;

test('synthetic organisation: migration twice, signed-document launch, review-only events and staff certificate recovery',
  {skip:!socket,timeout:60000},async t=>{
  assert.match(socket,/^\/tmp\/tenafy-(?:pr18-mysql|stamp-[a-z0-9-]+)\/mysql\.sock$/);
  const admin=await mysql.createConnection({socketPath:socket,user:'root',multipleStatements:true});
  const database='stamp_test_'+crypto.randomBytes(6).toString('hex');
  await admin.query(`CREATE DATABASE ${database}`);
  const pool=mysql.createPool({socketPath:socket,user:'root',database,multipleStatements:true,connectionLimit:8,supportBigNumbers:true,bigNumberStrings:true});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tenafy-stamp-files-'));
  t.after(async()=>{await pool.end();await admin.query(`DROP DATABASE ${database}`);await admin.end();fs.rmSync(dir,{recursive:true,force:true});});
  const migration=fs.readFileSync(path.join(__dirname,'../migrations-org/087_stamping_workstation.sql'),'utf8');
  await pool.query(migration);await pool.query(migration);
  const [tables]=await pool.execute("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME LIKE 'stamping%' ORDER BY TABLE_NAME",[database]);
  assert.deepEqual(tables.map(row=>row.name),['stamping_event','stamping_job']);
  await pool.query(`CREATE TABLE file (id BIGINT PRIMARY KEY,org_id BIGINT,item_name VARCHAR(255),filename VARCHAR(255),extension VARCHAR(10),mime_type VARCHAR(80),file_size BIGINT,storage_engine VARCHAR(40),is_private TINYINT,created_at DATETIME,deleted_at DATETIME)`);
  const app=express();app.use(express.json());
  let changed=false;
  const auth=(req,res,next)=>{
    if(!req.headers['x-staff-org'])return res.status(401).json({code:401});
    req.user={id:'7',orgId:req.headers['x-staff-org']};req.pool=pool;next();
  };
  const permission=(...perms)=>(req,res,next)=>{
    if(req.headers['x-staff-role']==='reader'&&perms.includes('LANDLORD/LEASING_EDIT'))return res.status(403).json({code:403});
    next();
  };
  const workstationToken='a'.repeat(64);
  app.use('/api/stamping',createStampingRouter({auth,permission,getPool:async()=>pool,secret,uploadsDir:dir,
    workstationOrg:'1',workstationDigest:hash(workstationToken),
    loadContext:async(p,org,id)=>{if(org!=='1'||!['500','501','502','503','504','505','506'].includes(id))return null;const c=context(id);if(changed)c.lease.price=20000;return c;}}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}/api/stamping`;
  const staff={'x-staff-org':'1','Content-Type':'application/json'};
  const call=async(method,url,body,headers=staff)=>{
    const res=await fetch(base+url,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    return {status:res.status,body:await res.json()};
  };
  const launch=async (id,edits={},remote=false)=>{
    const p=payload();delete p.request_id;delete p.lease_id;delete p.lease_no;delete p.signed_pdf_url;
    p.term.end='2028-11-30';p.rent={field:'monthly',amount:19000};
    Object.assign(p,edits);
    return call('POST',`/requests/${id}/launch`,{confirmed_signed_details:true,payload:p,remote});
  };
  const claim=async ticket=>call('POST','/companion/claim',{ticket},{'Content-Type':'application/json'});
  const token=res=>new URL(res.body.data.launch_uri).searchParams.get('ticket');
  const event=(session,status,extra={})=>call('POST','/companion/events',{status,...extra},{Authorization:`Bearer ${session}`,'Content-Type':'application/json'});
  assert.equal((await call('GET','/jobs',undefined,{})).status,401);
  assert.equal((await call('POST','/requests/500/launch',{},{...staff,'x-staff-role':'reader'})).status,403);
  assert.equal((await call('GET','/requests/500',undefined,{...staff,'x-staff-org':'2'})).status,404);
  assert.equal((await call('POST','/requests/500/launch',{payload:{}})).status,400);
  assert.equal((await launch('500',{term:payload().term,rent:{field:'monthly',amount:19000}})).status,400);
  const launches=await Promise.all([launch('500'),launch('500')]);assert.ok(launches.every(r=>r.status===200));
  const jobId=launches[0].body.data.job.id;assert.equal(jobId,launches[1].body.data.job.id);
  assert.equal(String(launches[0].body.data.job.signed_file_id),'900');
  assert.equal((await launch('503')).status,409);
  const claims=await Promise.all(launches.map(r=>claim(token(r))));
  assert.deepEqual(claims.map(r=>r.status).sort(),[200,409]);
  const live=claims.find(r=>r.status===200),session=live.body.data.session_token;
  assert.equal(live.body.data.job.status,'preparing');
  assert.equal(live.body.data.payload.signed_pdf_url,'/api/stamping/requests/500/document');
  assert.equal((await call('GET',`/jobs/${jobId}`,undefined,{...staff,'x-staff-org':'2'})).status,404);
  assert.equal((await call('GET',`/jobs/${jobId}`,undefined,{Authorization:`Bearer ${session}`})).status,401);
  assert.equal((await event(session,'stamped')).status,409);
  assert.equal((await event(session,'submission_pending')).status,409);
  changed=true;assert.equal((await event(session,'review_ready',{amount_due:'570'})).status,409);changed=false;
  assert.equal((await event(session,'review_ready',{amount_due:'570'})).status,200);
  assert.equal((await event(session,'review_ready',{amount_due:'999'})).status,409);
  assert.equal((await event(session,'submission_pending')).status,409);
  assert.equal((await launch('500')).status,409);
  assert.equal((await event(session,'payment_pending',{instrument_reference:'IRN1001'})).status,409);
  const attach=async(url,headers,reference='IRN1001',number='CERT1001',amount='570',bytes)=>{
    const body=new FormData();body.append('instrument_reference',reference);body.append('certificate_number',number);body.append('amount_paid',amount);body.append('confirmed_certificate','true');
    body.append('certificate',new Blob([bytes||await certificatePdf(reference,number)],{type:'application/pdf'}),'certificate.pdf');
    const res=await fetch(base+url,{method:'POST',headers,body});return {status:res.status,body:await res.json()};
  };
  const h={Authorization:`Bearer ${session}`};
  assert.equal((await attach('/companion/certificate',h)).status,409);
  const staffCertificate=`/jobs/${jobId}/certificate`;
  const staffUpload={'x-staff-org':'1'};
  assert.equal((await attach(staffCertificate,staffUpload,'IRN1001','CERT1001','999')).status,400);
  assert.equal((await attach(staffCertificate,staffUpload,'IRN1001','CERT1001','570',Buffer.from('not a PDF'))).status,400);
  const done=await attach(staffCertificate,staffUpload);assert.equal(done.status,200);assert.equal(done.body.data.status,'stamped');
  assert.equal((await attach(staffCertificate,staffUpload)).status,200);
  assert.equal((await event(session,'review_ready',{amount_due:'570'})).status,401);
  assert.equal((await launch('500')).status,409);
  const [[files]]=await pool.query('SELECT COUNT(*) AS n,MIN(is_private) AS private_flag FROM file');assert.equal(Number(files.n),1);assert.equal(Number(files.private_flag),1);
  assert.equal(fs.readdirSync(dir).length,1);
  const foreign=await fetch(base+`/jobs/${jobId}/certificate`,{headers:{...staff,'x-staff-org':'2'}});assert.equal(foreign.status,404);
  const certificate=await fetch(base+`/jobs/${jobId}/certificate`,{headers:staff});assert.equal(certificate.status,200);assert.equal(certificate.headers.get('cache-control'),'no-store');
  await certificate.arrayBuffer();
  const other=await launch('501');assert.equal(other.status,200);const otherClaim=await claim(token(other));const otherSession=otherClaim.body.data.session_token;
  await event(otherSession,'review_ready',{amount_due:'570'});
  assert.equal((await call('POST',`/jobs/${other.body.data.job.id}/uncertain`,{})).status,200);
  assert.equal((await launch('501')).status,409);
  const recovered=await attach(`/jobs/${other.body.data.job.id}/certificate`,{'x-staff-org':'1'},'IRN2002','CERT2002');
  assert.equal(recovered.status,200);assert.equal(recovered.body.data.status,'stamped');
  const stale=await launch('502');changed=true;assert.equal((await claim(token(stale))).status,409);changed=false;
  const reset=await launch('502');const resetClaim=await claim(token(reset));assert.equal(resetClaim.status,200);
  const resetSession=resetClaim.body.data.session_token;
  const stopped=await call('POST',`/jobs/${reset.body.data.job.id}/uncertain`,{});assert.equal(stopped.status,200);
  assert.equal((await event(resetSession,'review_ready',{amount_due:'570'})).status,401);
  const workstationHeaders={Authorization:`Bearer ${workstationToken}`,'Content-Type':'application/json'};
  const poll=()=>call('POST','/companion/workstation/poll',{},workstationHeaders);
  const sendRemote=id=>launch(id,{},true);
  const remoteClaim=job=>call('POST','/companion/workstation/claim',job,workstationHeaders);
  assert.equal((await sendRemote('505')).status,409);
  assert.equal((await call('POST','/companion/workstation/poll',{},staff)).status,401);
  assert.equal((await poll()).body.data,null, 'local launches do not appear in the remote queue');
  assert.deepEqual((await call('GET','/workstation')).body.data,{configured:true,available:true});
  assert.deepEqual((await call('GET','/workstation',undefined,{'x-staff-org':'2'})).body.data,{configured:false,available:false});
  const remote=await sendRemote('505');assert.equal(remote.status,200);
  assert.equal(remote.body.data.launch_uri,null);
  assert.equal(remote.body.data.job.remote_queued,true);
  assert.equal((await launch('505')).status,409);
  assert.equal((await sendRemote('505')).status,409);
  const remoteJob=(await poll()).body.data;
  assert.equal(remoteJob.id,remote.body.data.job.id);
  assert.equal((await remoteClaim({...remoteJob,version:remoteJob.version+1})).status,409);
  changed=true;assert.equal((await remoteClaim(remoteJob)).status,409);changed=false;
  const remoteClaims=await Promise.all([remoteClaim(remoteJob),remoteClaim(remoteJob)]);
  assert.deepEqual(remoteClaims.map(result=>result.status).sort(),[200,409]);
  const remoteSession=remoteClaims.find(result=>result.status===200).body.data.session_token;
  assert.equal((await event(remoteSession,'review_ready',{amount_due:'570'})).status,200);
  assert.equal((await event(remoteSession,'submission_pending')).status,409);
  await poll();
  const expires=await sendRemote('506');assert.equal(expires.status,200);
  const expiredJob=(await poll()).body.data;
  await pool.execute('UPDATE stamping_job SET ticket_expires_at=UTC_TIMESTAMP() WHERE id=?',[expiredJob.id]);
  assert.equal((await poll()).body.data,null);
  assert.equal((await remoteClaim(expiredJob)).status,409);
  const [[events]]=await pool.query('SELECT COUNT(*) AS n FROM stamping_event WHERE org_id=1');assert.ok(Number(events.n)>10);

  if(process.env.STAMP_HELPER_PYTHON || process.env.STAMP_HELPER_DIR) {
    assert.ok(process.env.STAMP_HELPER_PYTHON && process.env.STAMP_HELPER_DIR);
    const signedDocument=await PDFDocument.create();
    signedDocument.addPage().drawText('Synthetic tenancy agreement - test signature only');
    const signedBytes=Buffer.from(await signedDocument.save());
    fs.writeFileSync(path.join(dir,'synthetic-signed.pdf'),signedBytes);
    await pool.execute('INSERT INTO file (id,org_id,item_name,is_private) VALUES (?,?,?,?)',['904','1','synthetic-signed.pdf',1]);
    const signedRoute=base+'/requests/504/document';
    const signedResponse=await fetch(signedRoute,{headers:staff});
    assert.equal(signedResponse.status,200);
    assert.deepEqual(Buffer.from(await signedResponse.arrayBuffer()),signedBytes);
    assert.equal((await fetch(signedRoute,{headers:{...staff,'x-staff-org':'2'}})).status,404);
    const run=await promisify(execFile)(process.env.STAMP_HELPER_PYTHON,[
      path.join(__dirname,'../test-support/stampingReviewRoundTrip.py'),process.env.STAMP_HELPER_DIR,
      `http://127.0.0.1:${server.address().port}`,
    ],{timeout:30000});
    assert.match(run.stdout,/Stopped at Sign & Submit/);
    const [[review]]=await pool.execute('SELECT id, status, amount_due, instrument_reference FROM stamping_job WHERE org_id=? AND request_id=?',['1','504']);
    assert.equal(review.status,'review_ready');
    assert.equal(review.amount_due,'900.00');
    assert.equal(review.instrument_reference,null);
    const [audit]=await pool.execute('SELECT status FROM stamping_event WHERE org_id=? AND job_id=?',['1',review.id]);
    assert.deepEqual(audit.map(row=>row.status).sort(),['preparing','preparing','ready','review_ready','verification_required']);
    t.diagnostic('Actual companion HTTP client picked up the remote job. Fixture Chromium stopped at Sign & Submit and Tenafy persisted review_ready.');
  }
});
