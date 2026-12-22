-- Keep the session guard dormant until the separately approved cutover.
-- Once activated, ordinary DML cannot disable it or remove its control row.

CREATE TRIGGER portal_session_guard_state_cannot_be_disabled
BEFORE UPDATE OF enabled ON portal_session_guard_state
WHEN OLD.enabled = 1 AND NEW.enabled = 0
BEGIN
  SELECT RAISE(ABORT, 'C0_SESSION_GUARD_CANNOT_BE_DISABLED');
END;

-- INSERT OR REPLACE can otherwise rely on recursive DELETE-trigger behavior.
CREATE TRIGGER portal_session_guard_state_cannot_be_replaced_with_disabled
BEFORE INSERT ON portal_session_guard_state
WHEN NEW.singleton_id = 1 AND NEW.enabled = 0
 AND EXISTS (SELECT 1 FROM portal_session_guard_state WHERE singleton_id = 1 AND enabled = 1)
BEGIN
  SELECT RAISE(ABORT, 'C0_SESSION_GUARD_CANNOT_BE_DISABLED');
END;
