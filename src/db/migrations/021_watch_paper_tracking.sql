ALTER TABLE watch_target_setting ADD COLUMN arxiv_enabled INTEGER CHECK (arxiv_enabled IN (0, 1));
ALTER TABLE watch_target_setting ADD COLUMN arxiv_name TEXT;
ALTER TABLE watch_target_setting ADD COLUMN arxiv_paper_id TEXT;
ALTER TABLE watch_target_setting ADD COLUMN arxiv_aliases_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(arxiv_aliases_json) AND json_type(arxiv_aliases_json) = 'array');

INSERT OR IGNORE INTO watch_identifier (namespace, value, target_id, source_url)
SELECT 'openalex-author', 'A5059293268', id, 'https://orcid.org/0000-0002-2850-0176'
FROM watch_target WHERE id = 'niansong-zhang';

INSERT OR IGNORE INTO watch_identifier (namespace, value, target_id, source_url)
SELECT 'openalex-author', 'A5101471083', id, 'https://arxiv.org/abs/1802.04799'
FROM watch_target WHERE id = 'tianqi-chen';

INSERT OR IGNORE INTO watch_identifier (namespace, value, target_id, source_url)
SELECT 'arxiv-author', 'Tianqi Chen', id, 'https://arxiv.org/abs/1802.04799'
FROM watch_target WHERE id = 'tianqi-chen';
