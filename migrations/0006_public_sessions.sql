ALTER TABLE boss_sessions ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'private' CHECK(access_mode IN ('private', 'public'));
ALTER TABLE boss_sessions ADD COLUMN public_link_hash TEXT;
ALTER TABLE boss_sessions ADD COLUMN public_pin_hash TEXT;
ALTER TABLE boss_sessions ADD COLUMN public_generation INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX boss_sessions_public_link_hash ON boss_sessions(public_link_hash);
CREATE UNIQUE INDEX boss_sessions_public_pin_hash ON boss_sessions(public_pin_hash);

CREATE TABLE public_session_guests (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX public_session_guests_session_id ON public_session_guests(session_id);

CREATE TABLE session_suggestions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  guest_id TEXT REFERENCES public_session_guests(id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES discord_users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('kill_time', 'next_spawn')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted', 'rejected')),
  record_id TEXT NOT NULL,
  timer_respawn_at INTEGER,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by_user_id TEXT REFERENCES discord_users(id) ON DELETE SET NULL,
  UNIQUE(session_id, guest_id, record_id, timer_respawn_at, kind, status)
);
CREATE INDEX session_suggestions_session_status_created ON session_suggestions(session_id, status, created_at);
