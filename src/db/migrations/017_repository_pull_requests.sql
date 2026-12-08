ALTER TABLE tracked_repository ADD COLUMN track_pull_requests INTEGER CHECK (track_pull_requests IN (0, 1));
