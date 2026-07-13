CREATE TABLE discord_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  global_name TEXT,
  avatar_hash TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES discord_users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX auth_sessions_expires_at ON auth_sessions(expires_at);
CREATE INDEX auth_sessions_user_id ON auth_sessions(user_id);

CREATE TABLE boss_sessions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_user_id TEXT NOT NULL UNIQUE REFERENCES discord_users(id),
  invite_hash TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  last_write_at INTEGER NOT NULL
);

CREATE TABLE session_members (
  user_id TEXT PRIMARY KEY REFERENCES discord_users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  can_write INTEGER NOT NULL DEFAULT 0 CHECK(can_write IN (0, 1)),
  joined_at INTEGER NOT NULL
);
CREATE INDEX session_members_session_id ON session_members(session_id);

CREATE TABLE session_timers (
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, record_id)
);

CREATE TABLE session_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES boss_sessions(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES discord_users(id) ON DELETE SET NULL,
  legacy_actor_id TEXT,
  action TEXT NOT NULL,
  record_id TEXT,
  before_payload TEXT,
  after_payload TEXT,
  created_at INTEGER NOT NULL,
  ip_hash TEXT NOT NULL,
  country TEXT NOT NULL,
  colo TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  ray_id TEXT NOT NULL
);
CREATE INDEX session_audit_log_session_id_id ON session_audit_log(session_id, id DESC);

CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
