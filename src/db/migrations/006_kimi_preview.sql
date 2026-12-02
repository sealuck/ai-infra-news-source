CREATE TABLE kimi_preview (
  paper_key TEXT PRIMARY KEY,
  answers_json TEXT CHECK (answers_json IS NULL OR json_valid(answers_json)),
  checked_at_utc TEXT NOT NULL,
  retry_after_utc TEXT,
  last_error TEXT
) STRICT;
