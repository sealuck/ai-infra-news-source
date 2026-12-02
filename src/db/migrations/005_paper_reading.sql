CREATE TABLE paper_reading (
  revision_id TEXT PRIMARY KEY REFERENCES event_revision(id),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  retry_after_utc TEXT,
  last_error TEXT
) STRICT;
