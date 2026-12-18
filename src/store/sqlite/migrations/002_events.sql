-- Hook replay keys live in the store, committed with event_received and the event claim.
CREATE TABLE IF NOT EXISTS hook_replay (
  key TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

-- 'slot' for a scheduled minute, 'event' for an inbound event run.
ALTER TABLE automation_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'slot';
