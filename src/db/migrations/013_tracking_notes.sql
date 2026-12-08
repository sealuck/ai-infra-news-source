ALTER TABLE watch_target_setting ADD COLUMN note TEXT;
ALTER TABLE watch_target_setting ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1));
ALTER TABLE tracked_repository ADD COLUMN note TEXT NOT NULL DEFAULT '';
ALTER TABLE tracked_repository ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1));
