CREATE TABLE tracked_repository (
  repository TEXT PRIMARY KEY COLLATE NOCASE,
  project TEXT NOT NULL,
  category TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
) STRICT;

INSERT OR IGNORE INTO tracked_repository (repository, project, enabled)
SELECT identifier.value, target.name, target.tracking_enabled
FROM watch_identifier identifier JOIN watch_target target ON target.id = identifier.target_id
WHERE identifier.namespace = 'github-repo'
ORDER BY target.tracking_enabled DESC, identifier.value;
