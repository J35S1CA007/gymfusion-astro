-- Fresh-candidate additive fences. A pending C0 revision must deny new
-- sessions even though the last committed head remains stored for readback.
DROP TRIGGER IF EXISTS session_requires_current_c0_mapping;
CREATE TRIGGER session_requires_current_c0_mapping
BEFORE INSERT ON session
WHEN COALESCE((SELECT enabled FROM portal_session_guard_state WHERE singleton_id = 1), 1) = 1
 AND NOT EXISTS (
   SELECT 1
     FROM user u
     JOIN better_auth_identity_mapping m ON m.better_auth_user_id = u.id
     JOIN portal_account_status s ON s.better_auth_user_id = u.id
     JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = m.fusion_id_hmac
     JOIN c0_lifecycle_authority a ON a.fusion_id_hmac = h.fusion_id_hmac
    WHERE u.id = NEW.userId
      AND u.emailVerified = 1
      AND m.status = 'ACTIVE'
      AND s.status = 'ACTIVE'
      AND h.wix_member_id_hmac = m.wix_member_id_hmac
      AND h.contact_id_hmac = m.contact_id_hmac
      AND h.provisioning_intent_id_hmac = m.provisioning_intent_id_hmac
      AND h.event_id_hmac = m.c0_event_id_hmac
      AND h.lifecycle_revision = m.c0_revision
      AND h.generation = m.generation
      AND s.c0_revision = h.lifecycle_revision
      AND s.generation = h.generation
      AND a.state = 'READY'
      AND a.lifecycle_revision = h.lifecycle_revision
      AND h.lifecycle_state = 'CURRENT'
      AND h.eligibility_state = 'ELIGIBLE'
      AND h.restriction_state = 'CLEAR'
      AND h.provisioning_complete = 1
 )
BEGIN
  SELECT RAISE(ABORT, 'C0_SESSION_GUARD_DENIED');
END;

ALTER TABLE password_setup_intents ADD COLUMN c0_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE password_setup_intents ADD COLUMN c0_generation INTEGER NOT NULL DEFAULT 1;
CREATE TABLE password_setup_active_intents (
  better_auth_user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  setup_intent_id TEXT NOT NULL UNIQUE REFERENCES password_setup_intents(setup_intent_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_account_one_credential_per_user
  ON account(userId) WHERE providerId = 'credential';

CREATE TRIGGER password_setup_first_credential_requires_current_authority
BEFORE INSERT ON account
WHEN NEW.providerId = 'credential'
 AND NOT EXISTS (SELECT 1 FROM account WHERE userId = NEW.userId AND providerId = 'credential')
 AND NOT EXISTS (
   SELECT 1
     FROM password_setup_intents p
     JOIN password_setup_active_intents x ON x.setup_intent_id = p.setup_intent_id
     JOIN better_auth_identity_mapping m ON m.better_auth_user_id = p.better_auth_user_id
     JOIN portal_account_status s ON s.better_auth_user_id = m.better_auth_user_id
     JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = m.fusion_id_hmac
     JOIN c0_lifecycle_authority a ON a.fusion_id_hmac = h.fusion_id_hmac
    WHERE p.better_auth_user_id = NEW.userId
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
 )
BEGIN
  SELECT RAISE(ABORT, 'PASSWORD_SETUP_AUTHORITY_DENIED');
END;

CREATE TRIGGER password_setup_link_cannot_overwrite_credential
BEFORE UPDATE OF password ON account
WHEN NEW.providerId = 'credential'
 AND EXISTS (
   SELECT 1 FROM password_setup_intents p
   JOIN password_setup_active_intents x ON x.setup_intent_id = p.setup_intent_id
   WHERE p.better_auth_user_id = NEW.userId
     AND p.state IN ('DISPATCHING','ACCEPTED','INDETERMINATE')
     AND p.expires_at > unixepoch('subsec') * 1000
 )
BEGIN
  SELECT RAISE(ABORT, 'PASSWORD_SETUP_CREDENTIAL_EXISTS');
END;
