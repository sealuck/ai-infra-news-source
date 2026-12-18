-- Local arrival time belongs to a report membership, not to a paper's publication.
CREATE TABLE report_supplement (
  report_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  added_at_utc TEXT NOT NULL,
  PRIMARY KEY (report_id, event_id),
  FOREIGN KEY (report_id, event_id) REFERENCES daily_report_item(report_id, event_id) ON DELETE CASCADE
) STRICT;

-- For existing replays use the first observation in the matching issue.
-- A later metadata refresh must never move an older paper to the top.
INSERT INTO report_supplement (report_id, event_id, added_at_utc)
SELECT i.report_id, i.event_id, MIN(o.observed_at_utc)
FROM daily_report_item i
JOIN daily_report d ON d.id = i.report_id
JOIN event_revision v ON v.id = i.revision_id
JOIN revision_evidence e ON e.revision_id = v.id
JOIN source_record s ON s.id = e.source_record_id AND s.revision_key = v.revision_key
JOIN source_observation o ON o.source_record_id = s.id
JOIN source_run r ON r.id = o.source_run_id
JOIN run batch ON batch.id = r.run_id AND batch.cutoff_utc = d.cutoff_utc
WHERE s.source = 'arxiv' AND i.event_id = 'arxiv:' || s.external_id
  AND json_extract(s.payload_json, '$.replay.issue') = batch.issue_date
GROUP BY i.report_id, i.event_id;
