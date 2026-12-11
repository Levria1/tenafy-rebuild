-- Per signed document (including extensions), never per lease. No tenant sends.
CREATE TABLE IF NOT EXISTS stamping_job (
  id BIGINT NOT NULL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  request_id BIGINT NOT NULL,
  signed_file_id BIGINT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ready',
  version INT NOT NULL DEFAULT 1,
  source_hash CHAR(64) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  payload_json JSON NOT NULL,
  ticket_hash CHAR(64) DEFAULT NULL,
  ticket_expires_at DATETIME DEFAULT NULL,
  session_hash CHAR(64) DEFAULT NULL,
  instrument_reference VARCHAR(64) DEFAULT NULL,
  amount_due DECIMAL(14,2) DEFAULT NULL,
  certificate_number VARCHAR(64) DEFAULT NULL,
  amount_paid DECIMAL(14,2) DEFAULT NULL,
  certificate_file_id BIGINT DEFAULT NULL,
  error_code VARCHAR(64) DEFAULT NULL,
  created_by BIGINT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY stamping_document (org_id, request_id),
  UNIQUE KEY stamping_signed_file (org_id, signed_file_id),
  UNIQUE KEY stamping_instrument (org_id, instrument_reference),
  UNIQUE KEY stamping_certificate (org_id, certificate_number),
  KEY stamping_status (org_id, status)
);

CREATE TABLE IF NOT EXISTS stamping_event (
  id BIGINT NOT NULL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  status VARCHAR(32) NOT NULL,
  actor_type VARCHAR(16) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY stamping_events (org_id, job_id, created_at)
);
