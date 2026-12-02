CREATE TABLE topic (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES topic(id),
  label TEXT NOT NULL,
  CHECK (parent_id IS NULL OR parent_id <> id)
) STRICT;
CREATE INDEX topic_parent ON topic(parent_id);

CREATE TABLE watch_target (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'organization', 'team', 'project')),
  name TEXT NOT NULL,
  tracking_enabled INTEGER NOT NULL CHECK (tracking_enabled IN (0, 1))
) STRICT;
CREATE TABLE watch_identifier (
  namespace TEXT NOT NULL,
  value TEXT NOT NULL,
  target_id TEXT NOT NULL REFERENCES watch_target(id),
  source_url TEXT NOT NULL,
  PRIMARY KEY (namespace, value)
) STRICT;
CREATE TABLE watch_relation (
  id TEXT PRIMARY KEY,
  from_target_id TEXT NOT NULL REFERENCES watch_target(id),
  to_target_id TEXT NOT NULL REFERENCES watch_target(id),
  kind TEXT NOT NULL CHECK (kind IN ('affiliation', 'participation', 'part_of')),
  role TEXT NOT NULL,
  source_url TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  CHECK (from_target_id <> to_target_id),
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to)
) STRICT;
CREATE TABLE watch_proposal (
  id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'skipped')),
  approved_target_id TEXT REFERENCES watch_target(id),
  CHECK ((state = 'approved') = (approved_target_id IS NOT NULL))
) STRICT;

CREATE TABLE run (
  id TEXT PRIMARY KEY,
  fixture_id TEXT NOT NULL,
  issue_date TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  window_start_utc TEXT NOT NULL,
  cutoff_utc TEXT NOT NULL,
  CHECK (window_start_utc < cutoff_utc)
) STRICT;
CREATE TABLE source_run (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id),
  source TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('complete', 'partial', 'failed')),
  cursor TEXT,
  error TEXT,
  UNIQUE (run_id, source, scope_key)
) STRICT;
CREATE TABLE source_record (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  revision_key TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  published_json TEXT NOT NULL CHECK (json_valid(published_json)),
  submitted_json TEXT CHECK (submitted_json IS NULL OR json_valid(submitted_json)),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  evidence_hash TEXT NOT NULL,
  UNIQUE (source, external_id, revision_key)
) STRICT;
CREATE TABLE source_observation (
  source_run_id TEXT NOT NULL REFERENCES source_run(id),
  source_record_id TEXT NOT NULL REFERENCES source_record(id),
  observed_at_utc TEXT NOT NULL,
  PRIMARY KEY (source_run_id, source_record_id)
) STRICT;
CREATE TABLE evidence_manifest (
  run_id TEXT NOT NULL REFERENCES run(id),
  version INTEGER NOT NULL CHECK (version > 0),
  manifest_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (run_id, version),
  UNIQUE (run_id, manifest_hash)
) STRICT;
CREATE TABLE assessment_record (
  run_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  assessment_hash TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (run_id, assessment_hash),
  FOREIGN KEY (run_id, manifest_hash) REFERENCES evidence_manifest(run_id, manifest_hash)
) STRICT;

CREATE TABLE event (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('paper', 'release', 'technical_update')),
  first_published_json TEXT NOT NULL CHECK (json_valid(first_published_json))
) STRICT;
CREATE TABLE event_revision (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES event(id),
  revision_key TEXT NOT NULL,
  previous_revision_id TEXT,
  primary_topic_id TEXT NOT NULL REFERENCES topic(id),
  title TEXT NOT NULL,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
  reason_to_read TEXT NOT NULL,
  published_json TEXT NOT NULL CHECK (json_valid(published_json)),
  public_date TEXT,
  UNIQUE (event_id, id),
  UNIQUE (event_id, revision_key),
  UNIQUE (previous_revision_id),
  FOREIGN KEY (event_id, previous_revision_id) REFERENCES event_revision(event_id, id),
  CHECK (previous_revision_id IS NULL OR previous_revision_id <> id)
) STRICT;
CREATE INDEX event_revision_topic_date ON event_revision(primary_topic_id, public_date);
CREATE TABLE event_evidence (
  event_id TEXT NOT NULL REFERENCES event(id),
  source_record_id TEXT NOT NULL REFERENCES source_record(id),
  PRIMARY KEY (event_id, source_record_id)
) STRICT;
CREATE TABLE revision_evidence (
  revision_id TEXT NOT NULL REFERENCES event_revision(id),
  source_record_id TEXT NOT NULL REFERENCES source_record(id),
  PRIMARY KEY (revision_id, source_record_id)
) STRICT;
CREATE TABLE revision_target (
  revision_id TEXT NOT NULL REFERENCES event_revision(id),
  target_id TEXT NOT NULL REFERENCES watch_target(id),
  role TEXT NOT NULL CHECK (role IN ('author', 'organization', 'project')),
  PRIMARY KEY (revision_id, target_id, role)
) STRICT;
CREATE INDEX revision_target_lookup ON revision_target(target_id, role, revision_id);

CREATE TABLE daily_report (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES run(id),
  time_zone TEXT NOT NULL,
  cutoff_utc TEXT NOT NULL,
  UNIQUE (time_zone, cutoff_utc)
) STRICT;
CREATE TABLE daily_report_item (
  report_id TEXT NOT NULL REFERENCES daily_report(id),
  event_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  section TEXT NOT NULL CHECK (section IN ('new', 'recent')),
  PRIMARY KEY (report_id, event_id),
  UNIQUE (report_id, rank),
  FOREIGN KEY (event_id, revision_id) REFERENCES event_revision(event_id, id)
) STRICT;
CREATE TABLE review_item (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL UNIQUE REFERENCES event_revision(id),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'archived', 'skipped')),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0)
) STRICT;
CREATE TABLE review_decision (
  id TEXT PRIMARY KEY,
  review_item_id TEXT NOT NULL REFERENCES review_item(id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  expected_version INTEGER NOT NULL CHECK (expected_version >= 0),
  action TEXT NOT NULL CHECK (action IN ('archive', 'skip')),
  decided_at_utc TEXT NOT NULL,
  note TEXT NOT NULL,
  UNIQUE (review_item_id, request_id),
  UNIQUE (review_item_id, id)
) STRICT;
CREATE TABLE archive_entry (
  review_item_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL UNIQUE,
  archived_at_utc TEXT NOT NULL,
  archive_date TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  FOREIGN KEY (review_item_id, decision_id) REFERENCES review_decision(review_item_id, id)
) STRICT;
