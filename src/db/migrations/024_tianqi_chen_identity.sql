INSERT OR IGNORE INTO watch_identifier (namespace, value, target_id, source_url)
SELECT 'orcid', '0000-0002-5744-3940', id, 'https://csd.cmu.edu/people/faculty/tianqi-chen'
FROM watch_target
WHERE id = 'tianqi-chen' AND kind = 'person'
  AND NOT EXISTS (
    SELECT 1 FROM watch_identifier WHERE target_id = 'tianqi-chen' AND namespace = 'orcid'
  );

UPDATE OR IGNORE watch_identifier
SET value = 'A5023529355', source_url = 'https://orcid.org/0000-0002-5744-3940'
WHERE target_id = 'tianqi-chen' AND namespace = 'openalex-author' AND value = 'A5101471083'
  AND EXISTS (
    SELECT 1 FROM watch_identifier
    WHERE target_id = 'tianqi-chen' AND namespace = 'orcid' AND value = '0000-0002-5744-3940'
  );

DELETE FROM watch_identifier
WHERE target_id = 'tianqi-chen' AND namespace = 'openalex-author' AND value = 'A5101471083'
  AND EXISTS (
    SELECT 1 FROM watch_identifier
    WHERE target_id = 'tianqi-chen' AND namespace = 'openalex-author' AND value = 'A5023529355'
  );
