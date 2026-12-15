-- Optional reading aid. Keep the source snapshot and editorial summary immutable.
CREATE TABLE entry_figure (
  revision_id TEXT PRIMARY KEY REFERENCES event_revision(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  image_url TEXT NOT NULL,
  description TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest) = 64),
  format TEXT NOT NULL CHECK(format IN ('jpg', 'png', 'webp')),
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes BLOB NOT NULL CHECK(length(bytes) BETWEEN 1 AND 2621440)
) STRICT;
CREATE INDEX entry_figure_digest ON entry_figure(digest);
