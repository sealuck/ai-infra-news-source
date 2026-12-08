CREATE TABLE collection_setup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  arxiv_categories_json TEXT NOT NULL CHECK (json_valid(arxiv_categories_json)),
  interests TEXT NOT NULL
) STRICT;
