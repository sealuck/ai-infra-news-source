CREATE TABLE repository_candidate (
  repository TEXT PRIMARY KEY COLLATE NOCASE,
  project TEXT NOT NULL,
  category TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  paper_title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'skipped'))
) STRICT;
