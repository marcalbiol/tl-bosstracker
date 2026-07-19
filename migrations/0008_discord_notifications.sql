CREATE TABLE session_discord_webhooks (
  session_id TEXT PRIMARY KEY REFERENCES boss_sessions(id) ON DELETE CASCADE,
  webhook_id TEXT NOT NULL,
  webhook_name TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  encrypted_url TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE discord_spawn_notifications (
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  respawn_at INTEGER NOT NULL,
  threshold_minutes INTEGER NOT NULL CHECK(threshold_minutes IN (1, 10)),
  sent_at INTEGER,
  last_attempt_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(session_id, record_id, respawn_at, threshold_minutes)
);

CREATE INDEX discord_spawn_notifications_pending
  ON discord_spawn_notifications(sent_at, respawn_at, last_attempt_at);
