ALTER TABLE watch_target_setting ADD COLUMN categories_json TEXT NOT NULL DEFAULT '[]'
CHECK (json_valid(categories_json) AND json_type(categories_json) = 'array');
