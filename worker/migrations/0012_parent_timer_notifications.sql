-- Family-wide opt-out for timer notifications to parents. Existing families opt in.
ALTER TABLE family_settings ADD COLUMN timer_notifications_enabled INTEGER NOT NULL DEFAULT 1 CHECK (timer_notifications_enabled IN (0, 1));
