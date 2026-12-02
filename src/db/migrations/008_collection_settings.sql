CREATE TABLE paper_topic_setting (
  topic_id TEXT PRIMARY KEY REFERENCES topic(id),
  rules_json TEXT NOT NULL CHECK (json_valid(rules_json))
) STRICT;

CREATE TABLE watch_target_setting (
  target_id TEXT PRIMARY KEY REFERENCES watch_target(id)
) STRICT;
