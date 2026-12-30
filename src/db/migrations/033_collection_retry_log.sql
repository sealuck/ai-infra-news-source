-- Diagnostic history is independent of the live queue and survives recovery.
CREATE TABLE collection_retry_log (
  id INTEGER PRIMARY KEY,
  issue TEXT NOT NULL,
  source TEXT NOT NULL,
  scope TEXT NOT NULL,
  started_at_utc TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  records INTEGER NOT NULL,
  added INTEGER NOT NULL,
  pending INTEGER NOT NULL,
  fallback INTEGER NOT NULL,
  details_json TEXT NOT NULL CHECK(json_valid(details_json))
) STRICT;

CREATE TRIGGER collection_retry_log_limit AFTER INSERT ON collection_retry_log BEGIN
  DELETE FROM collection_retry_log WHERE id <= NEW.id - 500;
END;
