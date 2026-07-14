ALTER TABLE boss_sessions ADD COLUMN invite_expires_at INTEGER;
ALTER TABLE boss_sessions ADD COLUMN invite_generation INTEGER NOT NULL DEFAULT 0;
