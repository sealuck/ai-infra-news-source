-- Only interrupted collection scopes need a job. A lease survives a crashed worker.
CREATE TABLE collection_retry (
  issue TEXT NOT NULL,
  source TEXT NOT NULL,
  scope TEXT NOT NULL,
  due INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  checkpoint BLOB NOT NULL,
  PRIMARY KEY (issue, source, scope)
) STRICT;
CREATE INDEX collection_retry_due ON collection_retry(due);
CREATE TABLE collection_retry_seen (
  issue TEXT NOT NULL,
  alias TEXT NOT NULL,
  PRIMARY KEY (issue, alias)
) STRICT;
CREATE TABLE collection_supplement (
  alias TEXT PRIMARY KEY,
  issue TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK (json_valid(record_json))
) STRICT;
CREATE TABLE collection_cooldown (
  quota TEXT PRIMARY KEY,
  until_ms INTEGER NOT NULL
) STRICT;
