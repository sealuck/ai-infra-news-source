CREATE TABLE watch_author_enrichment (
  target_id TEXT PRIMARY KEY REFERENCES watch_target(id),
  input_key TEXT NOT NULL,
  enable_x INTEGER NOT NULL CHECK (enable_x IN (0, 1)),
  due_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claim_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX watch_author_enrichment_due ON watch_author_enrichment(due_at) WHERE due_at IS NOT NULL;

CREATE TRIGGER watch_author_enrichment_preserve_target_edit AFTER UPDATE ON watch_target
BEGIN
  UPDATE watch_author_enrichment SET enable_x = 0 WHERE target_id = NEW.id;
END;

CREATE TRIGGER watch_author_enrichment_preserve_setting_edit AFTER UPDATE ON watch_target_setting
BEGIN
  UPDATE watch_author_enrichment SET enable_x = 0 WHERE target_id = NEW.target_id;
END;
