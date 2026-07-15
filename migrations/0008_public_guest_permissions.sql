ALTER TABLE public_session_guests ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0 CHECK(can_write IN (0, 1));
