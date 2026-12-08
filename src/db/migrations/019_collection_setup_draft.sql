CREATE TABLE collection_setup_draft (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  job_id TEXT NOT NULL,
  form TEXT NOT NULL,
  analysis_json TEXT NOT NULL CHECK (json_valid(analysis_json))
) STRICT;
