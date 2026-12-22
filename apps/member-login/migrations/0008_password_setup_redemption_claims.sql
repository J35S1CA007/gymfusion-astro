-- Complete the fresh-candidate Better Auth setup flow. The setup token must
-- be explicitly redeemed through the setup handler before a first credential
-- can be inserted. Native Password Reset updates remain available.

DROP TRIGGER IF EXISTS password_setup_first_credential_requires_current_authority;
DROP TRIGGER IF EXISTS password_setup_link_cannot_overwrite_credential;

DROP INDEX IF EXISTS idx_one_active_portal_action_per_identity;
DROP INDEX IF EXISTS idx_portal_action_recovery;
ALTER TABLE portal_authorization_action_claims RENAME TO portal_authorization_action_claims_v7;

CREATE TABLE portal_authorization_action_claims (
  action_id TEXT PRIMARY KEY NOT NULL,
  fusion_id_hmac TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  operation TEXT NOT NULL CHECK (operation IN (
    'ACCOUNT_PROVISION','EOI_PART_2','EOI_PART_3','EOI_PART_4',
    'PASSWORD_SETUP_DISPATCH','PASSWORD_SETUP_REDEEM','PORTAL_READ','SESSION_CREATE'
  )),
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('AUTHORIZED','COMPLETED','RECONCILIATION_REQUIRED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO portal_authorization_action_claims
  (action_id, fusion_id_hmac, lifecycle_revision, generation, operation, payload_sha256, state, created_at, updated_at)
SELECT action_id, fusion_id_hmac, lifecycle_revision, generation, operation, payload_sha256, state, created_at, updated_at
FROM portal_authorization_action_claims_v7;
DROP TABLE portal_authorization_action_claims_v7;

CREATE UNIQUE INDEX idx_one_active_portal_action_per_identity
  ON portal_authorization_action_claims(fusion_id_hmac)
  WHERE state IN ('AUTHORIZED','RECONCILIATION_REQUIRED');
CREATE INDEX idx_portal_action_recovery
  ON portal_authorization_action_claims(state, updated_at);

CREATE TABLE password_setup_redemption_claims (
  action_id TEXT PRIMARY KEY NOT NULL,
  setup_intent_id TEXT NOT NULL REFERENCES password_setup_intents(setup_intent_id) ON DELETE RESTRICT,
  better_auth_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  payload_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('AUTHORIZED','COMPLETED','RECONCILIATION_REQUIRED')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_one_active_setup_redemption
  ON password_setup_redemption_claims(setup_intent_id)
  WHERE state IN ('AUTHORIZED','RECONCILIATION_REQUIRED');

CREATE TABLE password_setup_recovery_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  key_digest TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX idx_password_setup_recovery_attempts_window
  ON password_setup_recovery_attempts(key_digest, attempted_at);

-- Initial credential insertion is possible only through a durable claim that
-- names the exact active setup intent and the current C0 revision.
CREATE TRIGGER password_setup_first_credential_requires_redemption_claim
BEFORE INSERT ON account
WHEN NEW.providerId = 'credential'
 AND NOT EXISTS (SELECT 1 FROM account WHERE userId = NEW.userId AND providerId = 'credential')
 AND NOT EXISTS (
   SELECT 1
     FROM password_setup_redemption_claims r
     JOIN password_setup_intents p ON p.setup_intent_id = r.setup_intent_id
     JOIN password_setup_active_intents x ON x.setup_intent_id = p.setup_intent_id
     JOIN better_auth_identity_mapping m ON m.better_auth_user_id = p.better_auth_user_id
     JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
     JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = m.fusion_id_hmac
     JOIN c0_lifecycle_authority a ON a.fusion_id_hmac = h.fusion_id_hmac
     JOIN portal_authorization_action_claims q ON q.action_id = r.action_id
    WHERE r.better_auth_user_id = NEW.userId
      AND r.state = 'AUTHORIZED'
      AND p.state IN ('DISPATCHING','ACCEPTED','INDETERMINATE')
      AND p.expires_at > unixepoch('subsec') * 1000
      AND p.c0_revision = m.c0_revision
      AND p.c0_generation = m.generation
      AND m.status = 'ACTIVE'
      AND s.status = 'ACTIVE'
      AND s.c0_revision = h.lifecycle_revision
      AND s.generation = h.generation
      AND m.c0_revision = h.lifecycle_revision
      AND m.generation = h.generation
      AND h.lifecycle_state = 'CURRENT'
      AND h.eligibility_state = 'ELIGIBLE'
      AND h.restriction_state = 'CLEAR'
      AND h.provisioning_complete = 1
      AND a.state = 'READY'
      AND a.lifecycle_revision = h.lifecycle_revision
      AND q.state = 'AUTHORIZED'
      AND q.operation = 'PASSWORD_SETUP_REDEEM'
      AND q.fusion_id_hmac = h.fusion_id_hmac
      AND q.lifecycle_revision = h.lifecycle_revision
      AND q.generation = h.generation
      AND q.payload_sha256 = r.payload_sha256
 )
BEGIN
  SELECT RAISE(ABORT, 'PASSWORD_SETUP_AUTHORITY_DENIED');
END;

CREATE TRIGGER password_setup_consume_intent_after_credential_insert
AFTER INSERT ON account
WHEN NEW.providerId = 'credential'
 AND NOT EXISTS (SELECT 1 FROM account WHERE userId = NEW.userId AND providerId = 'credential' AND id <> NEW.id)
BEGIN
  UPDATE password_setup_intents
     SET state = 'CONSUMED', consumed_at = unixepoch('subsec') * 1000
   WHERE setup_intent_id = (
     SELECT x.setup_intent_id FROM password_setup_active_intents x
      WHERE x.better_auth_user_id = NEW.userId LIMIT 1
   )
     AND state IN ('DISPATCHING','ACCEPTED','INDETERMINATE');
  UPDATE password_setup_redemption_claims
     SET state = 'COMPLETED', updated_at = unixepoch('subsec') * 1000
   WHERE setup_intent_id = (SELECT x.setup_intent_id FROM password_setup_active_intents x WHERE x.better_auth_user_id = NEW.userId LIMIT 1)
     AND state = 'AUTHORIZED';
  DELETE FROM password_setup_active_intents WHERE better_auth_user_id = NEW.userId;
  UPDATE user SET emailVerified = 1, updatedAt = unixepoch('subsec') * 1000 WHERE id = NEW.userId;
END;
