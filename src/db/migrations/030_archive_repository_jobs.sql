CREATE TABLE archive_repository_job (
  revision_id TEXT PRIMARY KEY REFERENCES event_revision(id) ON DELETE CASCADE,
  due INTEGER NOT NULL DEFAULT 0,
  lease INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'queued',
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_json))
) STRICT;
CREATE INDEX archive_repository_due ON archive_repository_job(due, lease);
INSERT INTO archive_repository_job(revision_id) SELECT revision_id FROM review_item WHERE state='archived';
CREATE TRIGGER archive_repository_state AFTER UPDATE OF state ON review_item
WHEN OLD.state <> NEW.state BEGIN
  DELETE FROM archive_repository_job WHERE revision_id=NEW.revision_id;
  INSERT INTO archive_repository_job(revision_id) SELECT NEW.revision_id WHERE NEW.state='archived';
END;
