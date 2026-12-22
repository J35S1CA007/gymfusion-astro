-- Serialize cross-system protected actions against C0 lifecycle revisions.
CREATE TABLE portal_authorization_action_claims (
  action_id TEXT PRIMARY KEY NOT NULL,
  fusion_id_hmac TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  operation TEXT NOT NULL CHECK (operation IN (
    'EOI_PART_2','EOI_PART_3','EOI_PART_4','PASSWORD_SETUP_DISPATCH',
    'PASSWORD_SETUP_REDEEM','PORTAL_READ'
  )),
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('AUTHORIZED','COMPLETED','RECONCILIATION_REQUIRED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_one_active_portal_action_per_identity
  ON portal_authorization_action_claims(fusion_id_hmac)
  WHERE state IN ('AUTHORIZED','RECONCILIATION_REQUIRED');
CREATE INDEX idx_portal_action_recovery ON portal_authorization_action_claims(state, updated_at);
