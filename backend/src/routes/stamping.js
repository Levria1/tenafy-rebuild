const express = require('express');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { authenticate, requirePermission } = require('../middleware/auth');
const { getOrgPool } = require('../config/poolRegistry');
const { loadSignedRequestContext } = require('../services/stampingContext');
const workflow = require('../services/stampingWorkflow');
const sqlStore = require('../services/stampingStore');
const { validateCertificate } = require('../services/stampingCertificate');
const { buildStampingXml } = require('../services/stampingXml');

const sourceHash = ctx => workflow.hash({ payload: workflow.buildWorkstationPayload(ctx), signed_file_id: String(ctx.request.signed_file_id || '') });
function createStampingRouter({ auth = authenticate, permission = requirePermission, getPool = getOrgPool,
  loadContext = loadSignedRequestContext, store = sqlStore, secret = config.jwtSecret,
  workstationOrg = process.env.TENAFY_STAMP_WORKSTATION_ORG_ID,
  workstationDigest = process.env.TENAFY_STAMP_WORKSTATION_TOKEN_SHA256,
  uploadsDir = path.join(__dirname, '../../uploads'), checkCertificate = validateCertificate } = {}) {
  const router = express.Router();
  router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); next(); });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 4 } });
  const limited = rateLimit({ windowMs: 60000, max: 60, standardHeaders: true, legacyHeaders: false });
  const pollLimited = rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false });
  const staffLimited = rateLimit({ windowMs: 60000, max: 300, standardHeaders: true, legacyHeaders: false });
  const workstationConfigured = /^\d{1,20}$/.test(workstationOrg || '') && /^[a-f0-9]{64}$/.test(workstationDigest || '');
  let lastPoll = 0;
  const workstation = orgId => ({
    configured: workstationConfigured && String(orgId) === workstationOrg,
    available: workstationConfigured && String(orgId) === workstationOrg && Date.now() - lastPoll < 35000,
  });
  const handle = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (e) {
      const status = e.status || (e.code === 'ER_DUP_ENTRY' ? 409 : e.code === 'ER_NO_SUCH_TABLE' ? 503 : 500);
      if (status === 500) console.error('[Stamping] operation failed', e.code || 'unknown');
      res.status(status).json({ code: status, message: e.status ? e.message : status === 409 ? 'This IRD application or certificate is already recorded.' : status === 503 ? 'Stamping setup migration is required.' : 'Stamping operation failed. Check the existing application before retrying.' });
    }
  };
  const success = (res, data) => res.json({ code: 200, data });
  async function context(pool, orgId, id) {
    if (!/^\d{1,20}$/.test(String(id || ''))) throw new workflow.StampingError('Invalid contract ID.');
    const ctx = await loadContext(pool, orgId, id);
    if (!ctx) throw new workflow.StampingError('Signed contract not found.', 404);
    return ctx;
  }
  function capability(purpose, getToken) {
    return async (req, res, next) => {
      try {
        const token = getToken(req);
        const claims = workflow.readCapability(secret, token, purpose);
        req.stamp = { ...claims, token }; req.pool = await getPool(claims.orgId);
        next();
      } catch (e) { res.status(e.status || 401).json({ code: e.status || 401, message: 'Expired or invalid workstation authorisation.' }); }
    };
  }
  const helper = capability('session', req => String(req.headers.authorization || '').replace(/^Bearer /, ''));
  function workstationAuth(req, res, next) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
    if (!workstationConfigured || !match || !crypto.timingSafeEqual(
      Buffer.from(workflow.hash(match[1]), 'hex'), Buffer.from(workstationDigest, 'hex')
    )) return res.status(401).json({ code: 401, message: 'Invalid workstation credential.' });
    next();
  }
  const claimResponse = (res, result) => success(res, {
    job: workflow.publicJob(result.job), payload: result.job.payload_json, session_token: result.session,
    action: 'save_draft',
  });
  router.post('/companion/workstation/poll', pollLimited, workstationAuth, handle(async (req, res) => {
    const nextJob = await store.nextRemote(await getPool(workstationOrg), workstationOrg);
    lastPoll = Date.now();
    success(res, nextJob ? { id: String(nextJob.id), version: Number(nextJob.version), org_id: workstationOrg } : null);
  }));
  router.post('/companion/workstation/claim', pollLimited, workstationAuth, handle(async (req, res) => {
    const { id, version } = req.body || {};
    if (typeof id !== 'string' || !/^\d{1,20}$/.test(id) || !Number.isSafeInteger(version) || version < 1) {
      throw new workflow.StampingError('Invalid workstation job.');
    }
    const pool = await getPool(workstationOrg);
    const job = await store.get(pool, workstationOrg, id);
    const ctx = await context(pool, workstationOrg, job.request_id);
    const result = await store.claim(pool, { orgId: workstationOrg, jobId: id, remoteVersion: version, sourceHash: sourceHash(ctx),
      makeSession: () => workflow.signCapability(secret, { orgId: workstationOrg, jobId: id, purpose: 'session' }, '4h') });
    lastPoll = 0;
    claimResponse(res, result);
  }));
  router.post('/companion/claim', limited, capability('launch', req => req.body.ticket), handle(async (req, res) => {
    const { orgId, jobId, token } = req.stamp;
    const job = await store.get(req.pool, orgId, jobId);
    const ctx = await context(req.pool, orgId, job.request_id);
    const result = await store.claim(req.pool, { orgId, jobId, ticket: token, sourceHash: sourceHash(ctx),
      makeSession: () => workflow.signCapability(secret, { orgId, jobId, purpose: 'session' }, '4h') });
    claimResponse(res, result);
  }));
  router.post('/companion/events', limited, helper, handle(async (req, res) => {
    const { orgId, jobId, token } = req.stamp;
    if (!['preparing', 'verification_required', 'review_ready', 'draft_saving', 'draft_saved', 'failed', 'uncertain'].includes(req.body.status)) {
      throw new workflow.StampingError('Staff complete filing and payment in eTAX.', 409);
    }
    const job = await store.authorizeSession(req.pool, orgId, jobId, token);
    let currentHash;
    if (['review_ready', 'draft_saving'].includes(req.body.status)) currentHash = sourceHash(await context(req.pool, orgId, job.request_id));
    const result = await store.advance(req.pool, { orgId, jobId, session: token, status: req.body.status,
      details: { amount_due: req.body.amount_due, error_code: req.body.error_code }, sourceHash: currentHash });
    success(res, workflow.publicJob(result));
  }));
  router.get('/companion/xml', limited, helper, handle(async (req, res) => {
    const job = await store.authorizeSession(req.pool, req.stamp.orgId, req.stamp.jobId, req.stamp.token);
    res.type('application/xml'); res.send(buildStampingXml(job.payload_json));
  }));

  async function acceptCertificate(req, res) {
    if (req.body.confirmed_certificate !== 'true') throw new workflow.StampingError('Verify this certificate against the signed contract.');
    const orgId = req.user.orgId;
    const job = await store.get(req.pool, orgId, req.params.id);
    if (!req.file) throw new workflow.StampingError('Upload the IRD certificate PDF.');
    const reference = String(req.body.instrument_reference || '');
    const number = String(req.body.certificate_number || '');
    if (!workflow.isIrdReference(reference) || !workflow.isIrdReference(number)) throw new workflow.StampingError('IRD reference and certificate number are required.');
    await checkCertificate(req.file.buffer, reference, number);
    let savedPath;
    let result;
    try {
      result = await store.certificate(req.pool, { orgId, jobId: job.id,
        userId: req.user.id,
        reference, number, amount: req.body.amount_paid, pdf: req.file.buffer,
        saveFile: async (conn, bytes) => {
          const fileId = workflow.newId(), itemName = `stamp-${crypto.randomUUID()}.pdf`;
          fs.mkdirSync(uploadsDir, { recursive: true }); savedPath = path.join(uploadsDir, itemName);
          fs.writeFileSync(savedPath, bytes, { flag: 'wx', mode: 0o600 });
          await conn.execute(`INSERT INTO file (id, org_id, item_name, filename, extension, mime_type, file_size, storage_engine, is_private, created_at)
            VALUES (?, ?, ?, 'stamp-certificate.pdf', 'pdf', 'APPLICATION/PDF', ?, 'local', 1, UTC_TIMESTAMP())`, [fileId, orgId, itemName, bytes.length]);
          return fileId;
        } });
    } catch (e) { if (savedPath) fs.rmSync(savedPath, { force: true }); throw e; }
    success(res, workflow.publicJob(result));
  }
  const receivePdf = (req, res, next) => upload.single('certificate')(req, res, e => {
    if (e) res.status(400).json({ code: 400, message: 'Upload one PDF of at most 8 MB.' }); else next();
  });
  router.post('/companion/certificate', limited, helper, handle(async (req, res) => {
    await store.authorizeSession(req.pool, req.stamp.orgId, req.stamp.jobId, req.stamp.token);
    throw new workflow.StampingError('Staff must record the certificate in Tenafy after manual filing and payment.', 409);
  }));

  // Staff endpoints use the existing lease edit permission. Helper capabilities
  // have a different signing key and cannot authenticate to any staff endpoint.
  const read = permission('LANDLORD/LEASING_LIST', 'LANDLORD/LEASING_DETAIL');
  const edit = permission('LANDLORD/LEASING_EDIT');
  router.get('/jobs', staffLimited, auth, read, handle(async (req, res) => success(res, (await store.list(req.pool, req.user.orgId)).map(workflow.publicJob))));
  router.get('/workstation', staffLimited, auth, read, handle(async (req, res) => success(res, workstation(req.user.orgId))));
  router.get('/jobs/:id', staffLimited, auth, read, handle(async (req, res) => success(res, workflow.publicJob(await store.get(req.pool, req.user.orgId, req.params.id)))));
  router.post('/jobs/:id/submission', staffLimited, auth, edit, handle(async (req, res) => {
    const { submitted_on: submittedOn, instrument_reference: reference, version } = req.body || {};
    if (!workflow.validRecordedDate(submittedOn) || !workflow.isIrdReference(reference) || !Number.isSafeInteger(version) || version < 1) {
      throw new workflow.StampingError('Enter the actual submission date and IRD instrument reference.');
    }
    const job = await store.recordSubmission(req.pool, { orgId: req.user.orgId, jobId: req.params.id, userId: req.user.id, version, submittedOn, reference });
    success(res, workflow.publicJob(job));
  }));
  router.post('/jobs/:id/payment', staffLimited, auth, edit, handle(async (req, res) => {
    const { paid_on: paidOn, confirmed_payment: confirmed, version } = req.body || {};
    if (confirmed !== true || !workflow.validRecordedDate(paidOn) || !Number.isSafeInteger(version) || version < 1) {
      throw new workflow.StampingError('Confirm the payment and enter the actual payment date.');
    }
    const job = await store.recordPayment(req.pool, { orgId: req.user.orgId, jobId: req.params.id, userId: req.user.id, version, paidOn });
    success(res, workflow.publicJob(job));
  }));
  router.post('/jobs/:id/uncertain', staffLimited, auth, edit, handle(async (req, res) => success(res, workflow.publicJob(await store.markUncertain(req.pool, req.user.orgId, req.params.id, req.user.id)))));
  router.post('/jobs/:id/confirm-no-filing', staffLimited, auth, edit, handle(async (req, res) => {
    const { confirmed_no_filing: confirmed, version } = req.body || {};
    if (confirmed !== true || !Number.isSafeInteger(version) || version < 1) {
      throw new workflow.StampingError('Confirm there is no existing IRD application or payment for this job.');
    }
    const job = await store.confirmNoFiling(req.pool, {
      orgId: req.user.orgId, jobId: req.params.id, userId: req.user.id, version,
    });
    success(res, workflow.publicJob(job));
  }));
  router.get('/requests/:id', staffLimited, auth, read, handle(async (req, res) => {
    const ctx = await context(req.pool, req.user.orgId, req.params.id);
    const payload = workflow.buildWorkstationPayload(ctx);
    const job = await store.existing(req.pool, req.user.orgId, req.params.id);
    success(res, { payload, job: workflow.publicJob(job), reviewed_payload: job?.payload_json || null,
      source_changed: !!job && job.source_hash !== sourceHash(ctx), workstation: workstation(req.user.orgId) });
  }));
  router.post('/requests/:id/launch', staffLimited, auth, edit, handle(async (req, res) => {
    if (req.body.confirmed_signed_details !== true) throw new workflow.StampingError('Confirm these details against the signed agreement.');
    const remote = req.body.remote === true;
    if (remote && !workstation(req.user.orgId).available) throw new workflow.StampingError('TanePayments is offline or busy. Wait for the workstation to become available.', 409);
    const ctx = await context(req.pool, req.user.orgId, req.params.id);
    const payload = workflow.reviewedPayload(workflow.buildWorkstationPayload(ctx), req.body.payload);
    const errors = workflow.validateWorkstationPayload(payload);
    if (errors.length) throw new workflow.StampingError(`Complete or correct: ${errors.join('; ')}`);
    const result = await store.prepare(req.pool, { orgId: req.user.orgId, requestId: req.params.id, signedFileId: ctx.request.signed_file_id, userId: req.user.id, remote,
      sourceHash: sourceHash(ctx), payload,
      makeTicket: jobId => workflow.signCapability(secret, { orgId: req.user.orgId, jobId, purpose: 'launch' }, '5m') });
    success(res, { job: workflow.publicJob(result.job), launch_uri: remote ? null : `tenafy-stamp://run?ticket=${encodeURIComponent(result.ticket)}` });
  }));
  router.post('/jobs/:id/certificate', staffLimited, auth, edit, receivePdf, handle(acceptCertificate));
  router.get('/jobs/:id/xml', staffLimited, auth, read, handle(async (req, res) => {
    const job = await store.get(req.pool, req.user.orgId, req.params.id);
    res.type('application/xml'); res.setHeader('Content-Disposition', 'attachment; filename="ird-tenancy.xml"');
    res.send(buildStampingXml(job.payload_json));
  }));

  async function streamPdf(req, res, fileId) {
    const [[file]] = await req.pool.execute('SELECT item_name FROM file WHERE id = ? AND org_id = ? AND deleted_at IS NULL', [fileId, req.user.orgId]);
    if (!file?.item_name) throw new workflow.StampingError('PDF not found.', 404);
    const root = fs.realpathSync(uploadsDir);
    const candidate = path.resolve(root, file.item_name);
    if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate) || !fs.realpathSync(candidate).startsWith(root + path.sep)) throw new workflow.StampingError('PDF not found.', 404);
    res.type('application/pdf'); res.setHeader('Content-Disposition', 'inline; filename="contract-document.pdf"'); res.sendFile(candidate);
  }
  router.get('/requests/:id/document', staffLimited, auth, read, handle(async (req, res) => {
    const ctx = await context(req.pool, req.user.orgId, req.params.id);
    if (!ctx.request.signed_file_id) throw new workflow.StampingError('Signed PDF is missing.', 404);
    await streamPdf(req, res, ctx.request.signed_file_id);
  }));
  router.get('/jobs/:id/certificate', staffLimited, auth, read, handle(async (req, res) => {
    const job = await store.get(req.pool, req.user.orgId, req.params.id);
    if (!job.certificate_file_id) throw new workflow.StampingError('Certificate not yet recorded.', 404);
    await streamPdf(req, res, job.certificate_file_id);
  }));
  return router;
}
module.exports = createStampingRouter();
module.exports.createStampingRouter = createStampingRouter;
module.exports.sourceHash = sourceHash;
