-- Only open visits occupy the operator's slot. The audit trail retains the history.
CREATE TABLE IF NOT EXISTS customer_impersonations (
  id TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  operator_session_id TEXT NOT NULL UNIQUE REFERENCES user_sessions(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL UNIQUE REFERENCES user_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Removing a membership must leave its visit available for a final revocation audit.
  membership_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('support', 'setup', 'diagnosis', 'maintenance', 'other')),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (operator_id <> user_id),
  CHECK (operator_session_id <> session_id)
);
