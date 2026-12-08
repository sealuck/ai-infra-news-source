ALTER TABLE tracked_repository ADD COLUMN categories_json TEXT
CHECK (categories_json IS NULL OR (json_valid(categories_json) AND json_type(categories_json) = 'array'));
