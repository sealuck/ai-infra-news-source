CREATE TABLE setup_paper_index (
  paper_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  abstract TEXT NOT NULL,
  submitted TEXT,
  metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json))
) STRICT;

CREATE VIRTUAL TABLE setup_paper_search USING fts5(title, abstract, content='setup_paper_index', content_rowid='rowid', tokenize='porter unicode61');

CREATE TRIGGER setup_paper_index_insert AFTER INSERT ON setup_paper_index BEGIN
  INSERT INTO setup_paper_search(rowid, title, abstract) VALUES (new.rowid, new.title, new.abstract);
END;

CREATE TRIGGER setup_paper_index_update AFTER UPDATE ON setup_paper_index BEGIN
  INSERT INTO setup_paper_search(setup_paper_search, rowid, title, abstract) VALUES ('delete', old.rowid, old.title, old.abstract);
  INSERT INTO setup_paper_search(rowid, title, abstract) VALUES (new.rowid, new.title, new.abstract);
END;
