-- A direction keeps its first topic ID even when its original rule is removed.
-- Older topics without a mapping are independent. Never infer an assignment
-- from a legacy label or suffix.
CREATE TABLE paper_direction_rule (
  topic_id TEXT PRIMARY KEY REFERENCES topic(id),
  direction_id TEXT NOT NULL REFERENCES topic(id),
  removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
) STRICT;
CREATE INDEX paper_direction_members ON paper_direction_rule(direction_id, removed);
