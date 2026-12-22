CREATE TABLE IF NOT EXISTS pre_release_tester_run_claims (
  run_id TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  request_nonce_digest TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CLAIMED', 'COMPLETED', 'RECONCILIATION_REQUIRED')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, operation_key),
  UNIQUE (request_nonce_digest)
);

CREATE INDEX IF NOT EXISTS pre_release_tester_run_claims_expiry_idx
  ON pre_release_tester_run_claims (expires_at);

CREATE TABLE IF NOT EXISTS pre_release_tester_run_active_applicants (
  applicant_email_hmac TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'REVOKED', 'COMPLETED', 'RECONCILIATION_REQUIRED')),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pre_release_tester_run_request_nonces (
  nonce_digest TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS pre_release_tester_run_request_nonces_expiry_idx
  ON pre_release_tester_run_request_nonces (expires_at);
