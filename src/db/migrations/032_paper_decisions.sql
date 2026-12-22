CREATE TABLE paper_decision (
  manifest_hash TEXT NOT NULL,
  issue TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  version TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('selected','filtered','background','unrelated','editorial','unexplained')),
  reason TEXT NOT NULL,
  review_json TEXT CHECK(json_valid(review_json)),
  PRIMARY KEY(manifest_hash, paper_id, version)
) STRICT;
CREATE INDEX paper_decision_lookup ON paper_decision(paper_id,version,policy_hash,issue);

CREATE TABLE paper_rule_category (
  rule_key TEXT NOT NULL,
  category TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  PRIMARY KEY(rule_key, category, paper_id)
) STRICT;
