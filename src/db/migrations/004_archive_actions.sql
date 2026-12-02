CREATE TABLE review_item_new (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL UNIQUE REFERENCES event_revision(id),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'archived', 'skipped', 'deleted')),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0)
) STRICT;

CREATE TABLE review_decision_new (
  id TEXT PRIMARY KEY,
  review_item_id TEXT NOT NULL REFERENCES review_item_new(id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  expected_version INTEGER NOT NULL CHECK (expected_version >= 0),
  action TEXT NOT NULL CHECK (action IN ('archive', 'skip', 'restore', 'delete')),
  decided_at_utc TEXT NOT NULL,
  note TEXT NOT NULL,
  UNIQUE (review_item_id, request_id),
  UNIQUE (review_item_id, id)
) STRICT;

CREATE TABLE archive_entry_new (
  review_item_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE,
  archived_at_utc TEXT NOT NULL,
  archive_date TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  FOREIGN KEY (review_item_id, decision_id) REFERENCES review_decision_new(review_item_id, id)
) STRICT;

INSERT INTO review_item_new SELECT * FROM review_item;
INSERT INTO review_decision_new SELECT * FROM review_decision;
INSERT INTO archive_entry_new SELECT * FROM archive_entry;
DROP TABLE archive_entry;
DROP TABLE review_decision;
DROP TABLE review_item;
ALTER TABLE review_item_new RENAME TO review_item;
ALTER TABLE review_decision_new RENAME TO review_decision;
ALTER TABLE archive_entry_new RENAME TO archive_entry;

CREATE INDEX review_item_state ON review_item(state);
CREATE INDEX archive_verification_queue ON archive_entry(archived_at_utc, review_item_id)
  WHERE json_extract(snapshot_json, '$.verification') = 'queued';
