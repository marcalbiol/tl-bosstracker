CREATE TABLE session_suggestions_new (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  guest_id TEXT REFERENCES public_session_guests(id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES discord_users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('kill_time', 'next_spawn', 'location')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'rejected')),
  record_id TEXT NOT NULL,
  timer_respawn_at INTEGER,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by_user_id TEXT REFERENCES discord_users(id) ON DELETE SET NULL,
  UNIQUE(session_id, guest_id, record_id, timer_respawn_at, kind, status)
);
INSERT INTO session_suggestions_new SELECT * FROM session_suggestions;
DROP TABLE session_suggestions;
ALTER TABLE session_suggestions_new RENAME TO session_suggestions;
CREATE INDEX session_suggestions_session_status_created ON session_suggestions(session_id, status, created_at);
