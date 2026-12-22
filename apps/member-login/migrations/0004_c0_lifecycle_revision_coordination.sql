-- Coordinates C0 authorization changes with D1 authorization commits.
-- The per-FUSIONID key is a C0-generated HMAC; no applicant answers or email
-- addresses are stored in this journal.

CREATE TABLE c0_lifecycle_authority (
  fusion_id_hmac TEXT PRIMARY KEY NOT NULL,
  lifecycle_revision TEXT NOT NULL DEFAULT '0'
    CHECK (length(lifecycle_revision) > 0 AND lifecycle_revision NOT GLOB '*[^0-9]*'),
  state TEXT NOT NULL CHECK (state IN (
    'UNINITIALIZED', 'CHANGE_PENDING', 'READY', 'RECONCILIATION_REQUIRED'
  )),
  pending_command_id TEXT,
  pending_revision TEXT
    CHECK (pending_revision IS NULL OR (length(pending_revision) > 0 AND pending_revision NOT GLOB '*[^0-9]*')),
  pending_payload_sha256 TEXT,
  updated_at INTEGER NOT NULL,
  CHECK (
    (state IN ('CHANGE_PENDING', 'RECONCILIATION_REQUIRED') AND pending_command_id IS NOT NULL AND pending_revision IS NOT NULL AND pending_payload_sha256 IS NOT NULL)
    OR (state IN ('UNINITIALIZED', 'READY') AND pending_command_id IS NULL AND pending_revision IS NULL AND pending_payload_sha256 IS NULL)
  )
);

CREATE TABLE c0_lifecycle_revision_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  command_id TEXT NOT NULL,
  fusion_id_hmac TEXT NOT NULL,
  lifecycle_revision TEXT NOT NULL
    CHECK (length(lifecycle_revision) > 0 AND lifecycle_revision NOT GLOB '*[^0-9]*'),
  phase TEXT NOT NULL CHECK (phase IN ('PENDING', 'COMMITTED', 'RECONCILIATION_REQUIRED')),
  payload_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(command_id, phase)
);
CREATE INDEX idx_c0_lifecycle_revision_events_subject
  ON c0_lifecycle_revision_events(fusion_id_hmac, lifecycle_revision);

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
     JOIN c0_lifecycle_authority a ON a.fusion_id_hmac = m.fusion_id_hmac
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
      AND a.state = 'READY'
      AND a.lifecycle_revision = h.lifecycle_revision
 )
BEGIN
  SELECT RAISE(ABORT, 'C0_SESSION_GUARD_DENIED');
END;

CREATE TRIGGER c0_lifecycle_authority_cannot_be_deleted
BEFORE DELETE ON c0_lifecycle_authority
BEGIN
  SELECT RAISE(ABORT, 'C0_LIFECYCLE_AUTHORITY_REQUIRED');
END;
