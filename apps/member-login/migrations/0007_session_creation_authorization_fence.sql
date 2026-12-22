-- Include BetterAuth session creation in the same per-identity authorization
-- ordering used by protected portal reads, submissions, and C0 revisions.
DROP INDEX IF EXISTS idx_one_active_portal_action_per_identity;
DROP INDEX IF EXISTS idx_portal_action_recovery;
ALTER TABLE portal_authorization_action_claims RENAME TO portal_authorization_action_claims_v6;

CREATE TABLE portal_authorization_action_claims (
  action_id TEXT PRIMARY KEY NOT NULL,
  fusion_id_hmac TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  operation TEXT NOT NULL CHECK (operation IN (
    'EOI_PART_2','EOI_PART_3','EOI_PART_4','PASSWORD_SETUP_DISPATCH',
    'PASSWORD_SETUP_REDEEM','PORTAL_READ','SESSION_CREATE'
  )),
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('AUTHORIZED','COMPLETED','RECONCILIATION_REQUIRED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO portal_authorization_action_claims
  (action_id, fusion_id_hmac, lifecycle_revision, generation, operation, payload_sha256, state, created_at, updated_at)
SELECT action_id, fusion_id_hmac, lifecycle_revision, generation, operation, payload_sha256, state, created_at, updated_at
FROM portal_authorization_action_claims_v6;

DROP TABLE portal_authorization_action_claims_v6;
CREATE UNIQUE INDEX idx_one_active_portal_action_per_identity
  ON portal_authorization_action_claims(fusion_id_hmac)
  WHERE state IN ('AUTHORIZED','RECONCILIATION_REQUIRED');
CREATE INDEX idx_portal_action_recovery
  ON portal_authorization_action_claims(state, updated_at);
