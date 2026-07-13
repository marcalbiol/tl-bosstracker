CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  action TEXT NOT NULL,
  record_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  country TEXT NOT NULL,
  colo TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  ray_id TEXT NOT NULL,
  before_payload TEXT,
  after_payload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_log_created_at ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor_id ON audit_log(actor_id);
CREATE INDEX IF NOT EXISTS audit_log_ip_hash ON audit_log(ip_hash);
