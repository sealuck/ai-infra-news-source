-- Remove automatically imported method names and dependency links without evidence
-- that the paper released or directly advanced the project.
DELETE FROM revision_target
WHERE role = 'project' AND (revision_id, target_id) IN (
  SELECT r.id, t.target_id FROM event_revision r
  JOIN revision_target t ON t.revision_id = r.id
  WHERE (r.event_id, t.target_id) IN (
    ('arxiv:2609.30059', 'digest:project|inductor'),
    ('arxiv:2609.30059', 'digest:project|triton'),
    ('arxiv:2609.30059', 'helion'),
    ('arxiv:2611.13741', 'digest:project|arknife'),
    ('arxiv:2611.14681', 'digest:project|together compiler'),
    ('arxiv:2611.22280', 'digest:project|xm-sparse'),
    ('arxiv:2611.22280', 'sglang'),
    ('arxiv:2611.23848', 'vllm'),
    ('arxiv:2611.24458', 'digest:project|gpcplace'),
    ('arxiv:2611.25293', 'digest:project|fpga overlay'),
    ('arxiv:2611.26106', 'digest:project|ascmla'),
    ('arxiv:2611.26619', 'digest:project|tidecache'),
    ('arxiv:2611.26619', 'sglang')
  )
);
