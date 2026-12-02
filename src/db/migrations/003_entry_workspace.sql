CREATE TABLE entry_edit (
  revision_id TEXT PRIMARY KEY REFERENCES event_revision(id),
  version INTEGER NOT NULL CHECK (version > 0),
  title TEXT NOT NULL,
  reason_to_read TEXT NOT NULL,
  topic_id TEXT NOT NULL REFERENCES topic(id),
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  updated_at_utc TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('codex', 'user'))
) STRICT;
CREATE INDEX entry_edit_topic ON entry_edit(topic_id);

CREATE TABLE entry_target (
  revision_id TEXT NOT NULL REFERENCES entry_edit(revision_id),
  target_id TEXT NOT NULL REFERENCES watch_target(id),
  role TEXT NOT NULL CHECK (role IN ('author', 'organization', 'project')),
  PRIMARY KEY (revision_id, target_id, role)
) STRICT;
CREATE INDEX entry_target_lookup ON entry_target(target_id, role, revision_id);

CREATE VIEW effective_revision_target AS
  SELECT t.revision_id, t.target_id, t.role FROM revision_target t
  LEFT JOIN entry_edit edit ON edit.revision_id = t.revision_id
  WHERE json_type(edit.data_json, '$.entities.' || t.role) IS NULL
  UNION ALL
  SELECT revision_id, target_id, role FROM entry_target;

CREATE TABLE entry_label (
  event_id TEXT NOT NULL REFERENCES event(id),
  label_key TEXT NOT NULL,
  label TEXT NOT NULL,
  PRIMARY KEY (event_id, label_key)
) STRICT;
CREATE INDEX entry_label_lookup ON entry_label(label_key, event_id);

CREATE TABLE entry_comment (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES event_revision(id),
  section TEXT NOT NULL,
  quote TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at_utc TEXT NOT NULL
) STRICT;
CREATE INDEX entry_comment_revision ON entry_comment(revision_id, created_at_utc);
