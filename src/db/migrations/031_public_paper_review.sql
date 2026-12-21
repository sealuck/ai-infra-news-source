-- Explicitly released copy only. Editing a local draft never changes a public review.
CREATE TABLE public_paper_review (
  revision_id TEXT PRIMARY KEY REFERENCES event_revision(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json) AND json_type(summary_json) = 'object')
) STRICT;
