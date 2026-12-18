import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { issueWindow } from '../core/time.js';
import { transaction } from '../db/connection.js';
import { seedDatabase } from './config.js';
import { coverageManifestForRun, recordEditionCoverage, type EditionCoverage } from './edition-coverage.js';
import { createPaperEvidenceValidator } from './paper-evidence.js';
import { applyDecision, recordId, saveRecords, type RevisionDecision, type SourceRecord } from './publication.js';

const projectKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');

function paperProjectTargets(db: DatabaseSync, entry: DigestEntry) {
  const findProject = db.prepare("SELECT name FROM watch_target WHERE id = ? AND kind = 'project'");
  const findRepositories = db.prepare("SELECT lower(value) AS value FROM watch_identifier WHERE target_id = ? AND namespace = 'github-repo'");
  const repositories = entry.references.flatMap(record => {
    const url = URL.parse(record.url);
    const match = url?.hostname === 'github.com' && /^\/([^/]+)\/([^/]+)/.exec(url.pathname);
    return match ? [{ path: (match[1] + '/' + match[2]).toLowerCase(), name: projectKey(match[2]), label: record.payload.digestLabel }] : [];
  });
  const title = ' ' + [entry.title, entry.primary.payload.title].join(' ').toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
  const namedInTitle = (name: string) => {
    const words = name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return Boolean(words && title.includes(' ' + words + ' '));
  };
  const targets = entry.targets.filter(target => {
    if (target.role !== 'project') return true;
    const name = String(findProject.get(target.id)?.name ?? '');
    if (!namedInTitle(name)) return false;
    const known = new Set(findRepositories.all(target.id).map(row => row.value));
    return repositories.some(repo => known.has(repo.path) || repo.name === projectKey(name)
      || (target.id === 'digest:project|obaleth' && repo.path === 'parcorelab/aboleth' && repo.label === '代码已公开'));
  });
  const claimed = entry.summary.projects;
  if (!Array.isArray(claimed)) return targets;
  const matchedNames = new Set(targets.filter(target => target.role === 'project')
    .map(target => projectKey(String(findProject.get(target.id)?.name ?? ''))));
  const remember = db.prepare("INSERT INTO watch_target VALUES (?, 'project', ?, 0) ON CONFLICT (id) DO NOTHING");
  for (const value of claimed.slice(0, 10)) {
    if (typeof value !== 'string' || value.length > 100 || !namedInTitle(value)) continue;
    const key = projectKey(value);
    const matches = [...new Set(repositories.filter(repo => repo.name === key).map(repo => repo.path))];
    if (matchedNames.has(key) || matches.length !== 1) continue;
    const id = 'repo:project|' + matches[0];
    remember.run(id, value.trim());
    targets.push({ id, role: 'project' });
    matchedNames.add(key);
  }
  return targets;
}

interface DigestEntry extends Pick<RevisionDecision, 'eventId' | 'eventKind' | 'revisionKey' | 'topicId' | 'title' | 'reasonToRead' | 'targets' | 'summary'> {
  primary: SourceRecord;
  references: SourceRecord[];
  reports: { issue: string; section: 'new' | 'recent' }[];
}

interface DigestImport {
  schemaVersion: 1;
  id: string;
  source: string;
  targets?: { id: string; name: string; kind: 'person' | 'organization' | 'team' | 'project' }[];
  entries: DigestEntry[];
}

function assertEditionVersion(issue: string, entry: DigestEntry, prior: unknown) {
  assert(prior === undefined || prior === entry.revisionKey,
    `同一期日报不能收录同一事件的不同版本：${issue} ${entry.eventId} 已收录 ${prior}，本次为 ${entry.revisionKey}`);
}

export function importDigests(db: DatabaseSync, value: unknown, coverage?: EditionCoverage) {
  const draft = value as DigestImport;
  assert(draft?.schemaVersion === 1 && /^[a-z0-9-]+$/.test(draft.id) && typeof draft.source === 'string'
    && Array.isArray(draft.entries) && draft.entries.length, 'Invalid digest import');
  const byIssue = new Map<string, { entry: DigestEntry; section: 'new' | 'recent' }[]>();
  const revisions = new Set<string>();
  const issueVersions = new Map<string, string>();
  const validatePaper = createPaperEvidenceValidator(draft.entries.flatMap(entry => [entry.primary, ...entry.references]));
  for (const entry of draft.entries) {
    assert(typeof entry.eventId === 'string' && entry.eventId, 'Invalid digest event');
    if (entry.eventKind === 'paper') validatePaper(entry.primary, entry.summary.researchLinks);
    const arxiv = entry.eventId.startsWith('arxiv:');
    if (arxiv) assert(entry.eventKind === 'paper' && entry.primary.source === 'arxiv'
      && entry.eventId === 'arxiv:' + entry.primary.externalId && entry.revisionKey === entry.primary.revisionKey,
    'Imported arXiv paper must match its source and version');
    const key = JSON.stringify([entry.eventId, arxiv ? entry.revisionKey : null]);
    assert(!revisions.has(key), 'Duplicate digest event: ' + entry.eventId);
    revisions.add(key);
    assert(Array.isArray(entry.reports) && entry.reports.length, 'Missing report dates: ' + entry.eventId);
    const issues = new Set<string>();
    for (const { issue, section } of entry.reports) {
      assert((section === 'new' || section === 'recent') && !issues.has(issue), 'Invalid or duplicate edition: ' + entry.eventId);
      issues.add(issue);
      const member = issue + ':' + entry.eventId;
      assertEditionVersion(issue, entry, issueVersions.get(member));
      issueVersions.set(member, entry.revisionKey);
      const entries = byIssue.get(issue) ?? [];
      entries.push({ entry, section });
      byIssue.set(issue, entries);
    }
  }

  assert(!coverage || (byIssue.size === 1 && byIssue.has(coverage.issue)), 'Coverage must belong to the imported issue');
  seedDatabase(db);
  return transaction(db, () => {
    let created = 0;
    let linked = 0;
    const findEdition = db.prepare('SELECT id FROM daily_report WHERE time_zone = ? AND cutoff_utc = ?');
    const findRevision = db.prepare('SELECT id FROM event_revision WHERE event_id = ? AND revision_key = ?');
    const editionVersion = db.prepare(`SELECT r.revision_key FROM daily_report_item i
      JOIN event_revision r ON r.id = i.revision_id WHERE i.report_id = ? AND i.event_id = ?`);
    const findRun = db.prepare('SELECT assessment_hash FROM assessment_record WHERE run_id = ?');
    const findRank = db.prepare('SELECT COALESCE(MAX(rank), 0) AS rank FROM daily_report_item WHERE report_id = ?');
    const addReportItem = db.prepare(
      'INSERT INTO daily_report_item VALUES (?, ?, ?, ?, ?) ON CONFLICT (report_id, event_id) DO NOTHING',
    );
    const importedAt = new Date().toISOString();
    const addSupplement = db.prepare('INSERT INTO report_supplement (report_id, event_id, added_at_utc) VALUES (?, ?, ?)');
    const linkEvent = db.prepare('INSERT INTO event_evidence VALUES (?, ?) ON CONFLICT DO NOTHING');
    const linkRevision = db.prepare('INSERT INTO revision_evidence VALUES (?, ?) ON CONFLICT DO NOTHING');
    const rememberTarget = db.prepare('INSERT INTO watch_target VALUES (?, ?, ?, 0) ON CONFLICT (id) DO NOTHING');
    for (const target of draft.targets ?? []) rememberTarget.run(target.id, target.kind, target.name);

    for (const issue of [...byIssue.keys()].sort()) {
      const selected = byIssue.get(issue)!;
      const window = issueWindow(issue);
      const assessment = { schemaVersion: 1, source: draft.source, issue, entries: selected };
      const assessmentHash = hash(assessment);
      // Older editions predate the automatically derived X quote links. Compare
      // their exact stored representation without relaxing any editorial field.
      const matchesAssessment = (stored: unknown) => {
        if (stored === assessmentHash) return true;
        if (!coverage || draft.id !== 'daily-collector' || !selected.some(({ entry }) => entry.summary.socialSources)) return false;
        const legacy = structuredClone(assessment);
        for (const { entry } of legacy.entries) delete entry.summary.socialSources;
        return stored === hash(legacy);
      };
      const originalRunId = 'digest:' + draft.id + ':' + issue;
      const firstRun = findRun.get(originalRunId);
      const originalManifest = coverage && coverageManifestForRun(db, originalRunId);
      // A separate collection can supplement an issue. Older digests only stored the assessment hash.
      const runId = coverage && firstRun && (originalManifest
        ? originalManifest !== coverage.manifestHash : !matchesAssessment(firstRun.assessment_hash))
        ? originalRunId + ':' + coverage.manifestHash : originalRunId;
      const existingEdition = findEdition.get(window.timeZone, window.until);
      const reportId = existingEdition ? String(existingEdition.id) : runId;
      if (existingEdition) for (const { entry } of selected) {
        const prior = editionVersion.get(reportId, entry.eventId);
        assertEditionVersion(issue, entry, prior?.revision_key);
      }
      const priorRun = runId === originalRunId ? firstRun : findRun.get(runId);
      if (priorRun) {
        assert(matchesAssessment(priorRun.assessment_hash), 'Digest edition changed under the same import ID: ' + issue);
        if (coverage) recordEditionCoverage(db, coverage, runId);
        continue;
      }
      db.prepare('INSERT INTO run VALUES (?, ?, ?, ?, ?, ?)')
        .run(runId, draft.id, issue, window.timeZone, window.from, window.until);
      const records = new Map<string, SourceRecord>();
      for (const { entry } of selected) {
        for (const record of [entry.primary, ...entry.references]) {
          const url = new URL(record.url);
          assert(url.protocol === 'https:' && !url.username && !url.password, 'Invalid digest evidence URL');
          records.set(recordId(record), record);
        }
      }
      const aliases = saveRecords(db, runId, {
        observedAt: coverage?.collection.observedAt ?? new Date().toISOString(),
        records: [...records].map(([alias, record]) => ({ alias, record })), coverage: coverage?.collection.coverage ?? [],
      });
      const manifest = { window, source: draft.source, evidence: [...records.keys()] };
      const manifestHash = hash(manifest);
      db.prepare('INSERT INTO evidence_manifest VALUES (?, 1, ?, ?)').run(runId, manifestHash, JSON.stringify(manifest));
      db.prepare('INSERT INTO assessment_record VALUES (?, ?, ?, 1, ?)')
        .run(runId, manifestHash, assessmentHash, JSON.stringify(assessment));
      if (!existingEdition) {
        db.prepare('INSERT INTO daily_report VALUES (?, ?, ?, ?)').run(reportId, runId, window.timeZone, window.until);
      }
      if (coverage) recordEditionCoverage(db, coverage, runId);
      let rank = Number(findRank.get(reportId)?.rank);
      for (const { entry, section } of selected) {
        const { primary, references, reports, ...fields } = entry;
        const existing = findRevision.get(entry.eventId, entry.revisionKey);
        const revisionId = existing ? String(existing.id) :
          applyDecision(db, { ...fields, title: newsTitle(fields.title),
            kind: entry.eventId.startsWith('arxiv:') ? 'import_arxiv_version' : 'new_event',
            evidence: [recordId(primary)],
            targets: entry.eventKind === 'paper' ? paperProjectTargets(db, entry) : fields.targets }, aliases, window)!.revisionId;
        if (!existing) created++;
        for (const record of [primary, ...references]) {
          const id = recordId(record);
          linkEvent.run(entry.eventId, id);
          linkRevision.run(revisionId, id);
        }
        const added = Number(addReportItem.run(reportId, entry.eventId, revisionId, rank + 1, section).changes);
        if (added && entry.eventKind === 'paper' && (existingEdition || primary.payload.replay)) {
          addSupplement.run(reportId, entry.eventId, importedAt);
        }
        linked += added;
        rank++;
      }
    }
    return { issues: [...byIssue.keys()].sort(), entriesInSource: draft.entries.length, created, linked };
  });
}
