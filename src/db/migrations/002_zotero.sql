CREATE TABLE zotero_export (
  event_id TEXT NOT NULL REFERENCES event(id),
  server_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('authorizing', 'writing', 'saved', 'failed', 'uncertain')),
  item_key TEXT,
  updated_at_utc TEXT NOT NULL,
  message TEXT,
  PRIMARY KEY (event_id, server_id),
  CHECK ((state = 'saved') = (item_key IS NOT NULL))
) STRICT;
