-- Track the host executing each admin terminal session for multi-node routing and sweep isolation.
ALTER TABLE admin_terminal_sessions
  ADD COLUMN IF NOT EXISTS host_id TEXT;
