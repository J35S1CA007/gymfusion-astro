-- Fresh Part 1 → Member Login design. This is a new additive sequence based on
-- the 0001/0002 baseline; it does not reconstruct the missing Pass 9–14 SQL.

ALTER TABLE better_auth_identity_mapping ADD COLUMN provisioning_intent_id TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN c0_event_id TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN contact_id TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN c0_revision TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN fusion_id_hmac TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN wix_member_id_hmac TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN contact_id_hmac TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN provisioning_intent_id_hmac TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN c0_event_id_hmac TEXT;
ALTER TABLE better_auth_identity_mapping ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE portal_account_status ADD COLUMN c0_revision TEXT;
ALTER TABLE portal_account_status ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;

CREATE TABLE part1_subjects (
  subject_id TEXT PRIMARY KEY NOT NULL,
  submission_id_hmac TEXT NOT NULL UNIQUE,
  request_digest_hmac TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'SUBJECT_CREATED', 'SCREENING_CLAIMED', 'SCREENING_CLEAR', 'PROVISIONING_STARTED',
    'SCREENING_HELD', 'RECONCILIATION_REQUIRED', 'PROVISIONING_COMPLETE'
  )),
  screening_claim_id TEXT UNIQUE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE part1_decision_events (
  decision_id TEXT PRIMARY KEY NOT NULL,
  subject_id TEXT NOT NULL REFERENCES part1_subjects(subject_id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'SUBJECT_CREATED', 'SCREENING_CLAIMED', 'SCREENING_CLEAR',
    'SCREENING_UNKNOWN', 'HOLD_RECORDED', 'HOLD_PROJECTED',
    'PROVISIONING_STARTED', 'PROVISIONING_COMPLETE', 'RECONCILIATION_REQUIRED'
  )),
  command_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  UNIQUE(subject_id, revision)
);

CREATE TABLE part1_holds (
  hold_id TEXT PRIMARY KEY NOT NULL,
  subject_id TEXT NOT NULL REFERENCES part1_subjects(subject_id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  state TEXT NOT NULL CHECK (state IN ('PROJECTION_PENDING', 'ACTIVE', 'CLEARED')),
  wix_projection_id TEXT,
  command_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(subject_id, revision)
);
CREATE INDEX idx_part1_holds_active_subject ON part1_holds(subject_id, state);

CREATE TABLE c0_command_nonces (
  nonce TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE portal_c0_lifecycle_heads (
  fusion_id_hmac TEXT PRIMARY KEY NOT NULL,
  wix_member_id_hmac TEXT NOT NULL,
  contact_id_hmac TEXT NOT NULL,
  provisioning_intent_id_hmac TEXT NOT NULL,
  event_id_hmac TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL CHECK (length(lifecycle_revision) > 0 AND lifecycle_revision NOT GLOB '*[^0-9]*'),
  generation INTEGER NOT NULL CHECK (generation > 0),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('CURRENT','INACTIVE_LAPSED','FORMER_WITHDRAWN','REVIEW_HOLD','BLOCKED')),
  eligibility_state TEXT NOT NULL CHECK (eligibility_state IN ('ELIGIBLE', 'BLOCKED', 'REVIEW')),
  restriction_state TEXT NOT NULL CHECK (restriction_state IN ('CLEAR', 'ACTIVE', 'UNKNOWN')),
  provisioning_complete INTEGER NOT NULL CHECK (provisioning_complete IN (0,1)),
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_portal_c0_lifecycle_member ON portal_c0_lifecycle_heads(wix_member_id_hmac);

CREATE TABLE portal_session_guard_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL
);
INSERT INTO portal_session_guard_state(singleton_id, enabled, updated_at) VALUES (1, 0, unixepoch());

CREATE TRIGGER session_requires_current_c0_mapping
BEFORE INSERT ON session
WHEN COALESCE((SELECT enabled FROM portal_session_guard_state WHERE singleton_id = 1), 1) = 1
 AND NOT EXISTS (
   SELECT 1
     FROM user u
     JOIN better_auth_identity_mapping m ON m.better_auth_user_id = u.id
     JOIN portal_account_status s ON s.better_auth_user_id = u.id
     JOIN portal_c0_lifecycle_heads h ON h.fusion_id_hmac = m.fusion_id_hmac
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
      AND h.lifecycle_state = 'CURRENT'
      AND h.eligibility_state = 'ELIGIBLE'
      AND h.restriction_state = 'CLEAR'
      AND h.provisioning_complete = 1
 )
BEGIN
  SELECT RAISE(ABORT, 'C0_SESSION_GUARD_DENIED');
END;

CREATE TRIGGER portal_session_guard_state_cannot_be_deleted
BEFORE DELETE ON portal_session_guard_state
BEGIN
  SELECT RAISE(ABORT, 'C0_SESSION_GUARD_STATE_REQUIRED');
END;

CREATE TABLE password_setup_intents (
  setup_intent_id TEXT PRIMARY KEY NOT NULL,
  better_auth_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL CHECK (state IN ('DISPATCHING', 'ACCEPTED', 'INDETERMINATE', 'FAILED_CONFIRMED', 'CONSUMED', 'EXPIRED')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  dispatch_completed_at INTEGER,
  consumed_at INTEGER,
  UNIQUE(better_auth_user_id, generation)
);
CREATE INDEX idx_password_setup_active_user ON password_setup_intents(better_auth_user_id, generation DESC);

CREATE TABLE password_setup_attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  setup_intent_id TEXT NOT NULL REFERENCES password_setup_intents(setup_intent_id) ON DELETE CASCADE,
  attempted_at INTEGER NOT NULL
);
CREATE INDEX idx_password_setup_attempts_window ON password_setup_attempts(setup_intent_id, attempted_at);
