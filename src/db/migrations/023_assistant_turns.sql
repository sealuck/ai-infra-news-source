CREATE TABLE assistant_turn (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  running INTEGER NOT NULL CHECK (running IN (0, 1))
) STRICT;
