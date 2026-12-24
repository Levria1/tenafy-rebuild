const { newId, hash, isIrdReference, StampingError, transition, hasFilingRecord, canRetryWithoutFiling } = require('./stampingWorkflow');

function decode(row) {
  return row ? { ...row, payload_json: typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json } : null;
}
async function transaction(pool, work) {
  const conn = await pool.getConnection();
  try { await conn.beginTransaction(); const result = await work(conn); await conn.commit(); return result; }
  catch (e) { await conn.rollback(); throw e; }
  finally { conn.release(); }
}
async function get(conn, orgId, id, lock = false) {
  const [[row]] = await conn.execute(`SELECT *, (ticket_expires_at > UTC_TIMESTAMP()) AS ticket_valid
    FROM stamping_job WHERE org_id = ? AND id = ?${lock ? ' FOR UPDATE' : ''}`, [orgId, id]);
  if (!row) throw new StampingError('Stamping job not found.', 404);
  return decode(row);
}
async function event(conn, orgId, jobId, status, actor) {
  await conn.execute('INSERT INTO stamping_event (id, org_id, job_id, status, actor_type, actor_id) VALUES (?, ?, ?, ?, ?, ?)',
    [newId(), orgId, jobId, status, actor.type, String(actor.id)]);
}
async function update(conn, job, values) {
  // All column names originate inside this module / the fixed transition map.
  const keys = Object.keys(values);
  const [result] = await conn.execute(`UPDATE stamping_job SET ${keys.map(k => `${k} = ?`).join(', ')}, version = version + 1,
    updated_at = UTC_TIMESTAMP() WHERE id = ? AND org_id = ? AND version = ?`,
  [...keys.map(k => values[k]), job.id, job.org_id, job.version]);
  if (Number(result.affectedRows) !== 1) throw new StampingError('Stamping job changed. Reload it before continuing.', 409);
  return get(conn, job.org_id, job.id);
}
async function existing(pool, orgId, requestId) {
  const [[row]] = await pool.execute(`SELECT *, (ticket_expires_at > UTC_TIMESTAMP()) AS ticket_valid
    FROM stamping_job WHERE org_id = ? AND request_id = ?`, [orgId, requestId]);
  return decode(row);
}
async function list(pool, orgId) {
  const [rows] = await pool.execute(`SELECT *, (ticket_expires_at > UTC_TIMESTAMP()) AS ticket_valid
    FROM stamping_job WHERE org_id = ?
    ORDER BY (status = 'payment_pending' AND submitted_on IS NOT NULL) DESC, updated_at DESC LIMIT 2000`, [orgId]);
  return rows.map(decode);
}
// A ready job with an expiry and no ticket hash is reserved for the paired workstation.
// Local launches always have a ticket hash. Both routes use the same row lock and expiry.
async function nextRemote(pool, orgId) {
  const [[row]] = await pool.execute(`SELECT id, version FROM stamping_job
    WHERE org_id = ? AND status = 'ready' AND ticket_hash IS NULL AND ticket_expires_at > UTC_TIMESTAMP()
    ORDER BY updated_at, id LIMIT 1`, [orgId]);
  return row || null;
}
async function prepare(pool, { orgId, requestId, signedFileId, userId, sourceHash, payload, makeTicket, remote = false }) {
  return transaction(pool, async conn => {
    await conn.execute(`INSERT INTO stamping_job
      (id, org_id, request_id, signed_file_id, source_hash, payload_hash, payload_json, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
    [newId(), orgId, requestId, signedFileId, sourceHash, hash(payload), JSON.stringify(payload), userId]);
    const [[found]] = await conn.execute('SELECT id FROM stamping_job WHERE org_id = ? AND request_id = ? FOR UPDATE', [orgId, requestId]);
    if (!found) throw new StampingError('This signed PDF is already linked to another stamping request.', 409);
    const job = await get(conn, orgId, found.id, true);
    if (!['ready', 'failed'].includes(job.status) || hasFilingRecord(job)) throw new StampingError('This contract already has a stamping attempt. Check its application/reference before starting another.', 409);
    if (job.status === 'ready' && job.ticket_hash == null && Number(job.ticket_valid) === 1) {
      throw new StampingError('This contract is already queued on TanePayments.', 409);
    }
    const ticket = remote ? null : makeTicket(String(job.id));
    const result = await update(conn, job, { status: 'ready', signed_file_id: signedFileId, source_hash: sourceHash, payload_hash: hash(payload),
      payload_json: JSON.stringify(payload), ticket_hash: remote ? null : hash(ticket),
      ticket_expires_at: new Date(Date.now() + 5 * 60000).toISOString().slice(0, 19).replace('T', ' '), session_hash: null, error_code: null });
    await event(conn, orgId, job.id, 'ready', { type: 'staff', id: userId });
    return { job: result, ticket };
  });
}
async function claim(pool, { orgId, jobId, ticket, remoteVersion, sourceHash, makeSession }) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    const matches = remoteVersion === undefined ? job.ticket_hash === hash(ticket)
      : job.ticket_hash == null && Number(job.version) === remoteVersion;
    if (job.status !== 'ready' || hasFilingRecord(job) || !matches || Number(job.ticket_valid) !== 1) {
      throw new StampingError('This launch has expired or was already used. Check the job in Tenafy.', 409);
    }
    if (job.source_hash !== sourceHash) throw new StampingError('Contract details changed. Review and prepare this job again.', 409);
    const session = makeSession();
    const result = await update(conn, job, { status: 'preparing', ticket_hash: null, ticket_expires_at: null, session_hash: hash(session) });
    await event(conn, orgId, job.id, 'preparing', { type: 'helper', id: job.id });
    return { job: result, session };
  });
}
async function authorizeSession(pool, orgId, jobId, session) {
  const job = await get(pool, orgId, jobId);
  if (!job.session_hash || job.session_hash !== hash(session)) throw new StampingError('Workstation session no longer valid.', 401);
  return job;
}
async function advance(pool, { orgId, jobId, session, status, details, sourceHash }) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    if (job.session_hash !== hash(session)) throw new StampingError('Workstation session no longer valid.', 401);
    const recordsAssessment = ['review_ready', 'draft_saving'].includes(status);
    if (recordsAssessment && sourceHash !== job.source_hash) throw new StampingError('Contract changed since preparation. Review the signed PDF again.', 409);
    // Idempotent delivery of exactly the same observation is safe. Never repeat a portal action.
    if (job.status === status) {
      if (recordsAssessment && Number(job.amount_due) !== Number(details.amount_due)) throw new StampingError('Conflicting IRD amount.', 409);
      return job;
    }
    const next = transition(job, status, details);
    const result = await update(conn, job, next);
    await event(conn, orgId, job.id, status, { type: 'helper', id: job.id });
    return result;
  });
}
async function recordSubmission(pool, { orgId, jobId, userId, version, reference, submittedOn }) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    if (job.submitted_on === submittedOn && job.instrument_reference === reference) return job;
    if (Number(job.version) !== version || job.submitted_on || job.paid_on || job.certificate_file_id ||
      !['review_ready', 'draft_saved', 'uncertain', 'payment_pending'].includes(job.status) || job.amount_due == null ||
      (job.instrument_reference && job.instrument_reference !== reference)) {
      throw new StampingError('Check the existing stamping job before recording a submission.', 409);
    }
    const result = await update(conn, job, { status: 'payment_pending', submitted_on: submittedOn,
      instrument_reference: reference, session_hash: null, error_code: null });
    await event(conn, orgId, job.id, 'submission_recorded', { type: 'staff', id: userId });
    return result;
  });
}
async function recordPayment(pool, { orgId, jobId, userId, version, paidOn }) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    if (job.paid_on === paidOn) return job;
    if (Number(job.version) !== version || job.status !== 'payment_pending' || !job.submitted_on ||
      !job.instrument_reference || job.paid_on || job.amount_due == null) {
      throw new StampingError('Record the IRD submission before confirming payment.', 409);
    }
    if (paidOn < job.submitted_on) throw new StampingError('The payment date cannot be before submission.');
    const result = await update(conn, job, { status: 'paid', paid_on: paidOn, amount_paid: job.amount_due });
    await event(conn, orgId, job.id, 'payment_recorded', { type: 'staff', id: userId });
    return result;
  });
}
async function certificate(pool, { orgId, jobId, userId, reference, number, amount, pdf, saveFile }) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    if (job.status === 'stamped') {
      if (job.instrument_reference !== reference || job.certificate_number !== number || Number(job.amount_paid) !== Number(amount)) throw new StampingError('Conflicting certificate.', 409);
      return job;
    }
    if (!['review_ready', 'draft_saved', 'payment_pending', 'uncertain', 'paid'].includes(job.status) ||
      (job.submitted_on && job.status !== 'paid') ||
      (job.status === 'payment_pending' && !job.instrument_reference) ||
      (job.instrument_reference && job.instrument_reference !== reference)) {
      throw new StampingError('Match the certificate to the recorded IRD application before marking it stamped.', 409);
    }
    if (!isIrdReference(number) || job.amount_due == null || !/^\d{1,11}(\.\d{1,2})?$/.test(String(amount)) || Number(amount) !== Number(job.amount_due)) {
      throw new StampingError('Certificate number and paid amount must match the reviewed IRD application.');
    }
    const fileId = await saveFile(conn, pdf);
    const result = await update(conn, job, { status: 'stamped', instrument_reference: reference, certificate_file_id: fileId, certificate_number: number, amount_paid: Number(amount).toFixed(2), session_hash: null });
    await event(conn, orgId, job.id, 'stamped', { type: 'staff', id: userId });
    return result;
  });
}
async function markUncertain(pool, orgId, jobId, userId) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    if (job.submitted_on || !['preparing', 'review_ready', 'draft_saving', 'verification_required', 'submission_pending', 'payment_pending'].includes(job.status)) throw new StampingError('This job cannot be moved to verification.', 409);
    const result = await update(conn, job, { status: 'uncertain', session_hash: null, error_code: 'staff_verification_required' });
    await event(conn, orgId, job.id, 'uncertain', { type: 'staff', id: userId });
    return result;
  });
}

async function confirmNoFiling(pool, { orgId, jobId, userId, version }) {
  return transaction(pool, async conn => {
    const job = await get(conn, orgId, jobId, true);
    if (Number(job.version) !== version) throw new StampingError('Stamping job changed. Reload it before continuing.', 409);
    if (!canRetryWithoutFiling(job)) throw new StampingError('Only a job awaiting review or verification with no recorded IRD filing can be retried.', 409);
    const result = await update(conn, job, {
      status: 'ready', ticket_hash: null, ticket_expires_at: null, session_hash: null, amount_due: null, error_code: null,
    });
    await event(conn, orgId, job.id, 'no_filing_confirmed', { type: 'staff', id: userId });
    return result;
  });
}

module.exports = { get, existing, list, nextRemote, prepare, claim, authorizeSession, advance, recordSubmission, recordPayment, certificate, markUncertain, confirmNoFiling };
