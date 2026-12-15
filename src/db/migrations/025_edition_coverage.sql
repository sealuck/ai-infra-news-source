-- A collection can be registered before review and can finish without a publication.
-- A report may also receive several independent collections in the same window.
CREATE TABLE edition_coverage (
  manifest_hash TEXT PRIMARY KEY,
  issue_date TEXT NOT NULL,
  observed_at_utc TEXT NOT NULL,
  coverage_json TEXT NOT NULL CHECK (json_valid(coverage_json) AND json_type(coverage_json) = 'array'),
  run_id TEXT UNIQUE REFERENCES run(id) ON DELETE SET NULL,
  unselected INTEGER NOT NULL DEFAULT 0 CHECK (unselected IN (0, 1)),
  CHECK (run_id IS NULL OR unselected = 0)
) STRICT;
CREATE INDEX edition_coverage_by_date ON edition_coverage(issue_date, observed_at_utc);

-- Previous daily candidate registrations contain the real scope outcomes.
-- Digest evidence alone cannot establish whether a source was completely read.
INSERT OR IGNORE INTO edition_coverage(manifest_hash, issue_date, observed_at_utc, coverage_json)
SELECT m.manifest_hash, r.issue_date, json_extract(m.payload_json, '$.collection.observedAt'),
  json_extract(m.payload_json, '$.collection.coverage')
FROM evidence_manifest m JOIN run r ON r.id = m.run_id
WHERE r.fixture_id = 'daily-candidates'
  AND json_extract(m.payload_json, '$.window.issue') = r.issue_date
  AND json_type(m.payload_json, '$.collection.coverage') = 'array'
  AND json_type(m.payload_json, '$.collection.observedAt') = 'text'
ORDER BY m.version;
