CREATE TABLE paper_abstract_translation (
  revision_id TEXT PRIMARY KEY REFERENCES event_revision(id) ON DELETE CASCADE,
  original_hash TEXT NOT NULL,
  translation TEXT NOT NULL CHECK (length(translation) > 0)
) STRICT;
