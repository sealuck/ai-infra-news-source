import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { root, transaction } from '../db/connection.js';
import { eventLink } from './news-policy.js';
import { enqueueWatchEnrichment } from './watch-enrichment.js';

export type Namespace = 'x' | 'github-user' | 'github-repo' | 'arxiv-author';
export type Identity = [Namespace, string];
export const watchNamespaces = ['x', 'arxiv-author'] as const;
interface Proposal {
  name: string;
  reason: string;
  url: string;
  identities: Identity[];
  itemId?: string;
  evidenceTitle?: string;
  pendingX?: { handle: string; kind: 'person' | 'organization' };
}

function identityKey([namespace, value]: Identity) {
  return [namespace, value.normalize('NFKC').toLowerCase()];
}

export function normalizedByline(name: string) {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function arxivWatchPaper(value: string) {
  const direct = /^(?:arxiv:)?(\d{4}\.\d{4,5})(?:v[1-9]\d*)?$/i.exec(value)?.[1];
  const url = URL.parse(value);
  const localPath = !url ? value : ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url.pathname : '';
  const local = /^\/events\/arxiv(?::|%3A)(\d{4}\.\d{4,5})$/i.exec(localPath)?.[1];
  const linked = eventLink(value);
  return direct ?? local ?? (linked?.startsWith('arxiv:') ? linked.slice(6) : undefined);
}

export function verifiedByline(db: DatabaseSync, paperId: string, name: string) {
  for (const row of db.prepare("SELECT payload_json FROM source_record WHERE source = 'arxiv' AND external_id = ? ORDER BY rowid DESC").all(paperId)) {
    const payload = JSON.parse(String(row.payload_json)) as { authors?: unknown };
    if (!Array.isArray(payload.authors)) continue;
    const matching = payload.authors.filter((author): author is string => typeof author === 'string'
      && normalizedByline(author) === normalizedByline(name));
    if (matching.length === 1) return matching[0].trim();
  }
  return undefined;
}

function uniqueBylinePosition(payloadJson: unknown, bylines: string[]) {
  if (typeof payloadJson !== 'string') return undefined;
  const authors = (JSON.parse(payloadJson) as { authors?: unknown } | null)?.authors;
  if (!Array.isArray(authors) || authors.some(author => typeof author !== 'string' || !author.trim())) return undefined;
  const names = new Set(bylines.map(normalizedByline));
  const positions = authors.flatMap((author, index) => names.has(normalizedByline(author)) ? [index + 1] : []);
  return positions.length === 1 ? positions[0] : undefined;
}

export function paperWatchOwners(db: DatabaseSync, paperId: string, name: string) {
  const rows = db.prepare(`SELECT i.target_id, i.value AS name, i.source_url AS paper, s.removed
    FROM watch_identifier i LEFT JOIN watch_target_setting s ON s.target_id = i.target_id
    WHERE i.namespace = 'arxiv-author'
    UNION ALL SELECT target_id, arxiv_name AS name, arxiv_paper_id AS paper, removed
    FROM watch_target_setting WHERE arxiv_paper_id = ?
    UNION ALL SELECT p.approved_target_id AS target_id, json_extract(i.value, '$[1]') AS name,
      json_extract(p.evidence_ref, '$.url') AS paper, s.removed
    FROM watch_proposal p LEFT JOIN watch_target_setting s ON s.target_id = p.approved_target_id,
      json_each(CASE WHEN json_valid(p.evidence_ref) THEN p.evidence_ref END, '$.identities') i
    WHERE p.state = 'approved' AND i.type = 'array' AND json_extract(i.value, '$[0]') = 'arxiv-author'
      AND json_extract(p.evidence_ref, '$.url') LIKE ?`).all(paperId, '%' + paperId + '%');
  return rows.filter(row => arxivWatchPaper(String(row.paper)) === paperId && normalizedByline(String(row.name)) === normalizedByline(name))
    .map(row => ({ id: String(row.target_id), removed: row.removed === 1 }));
}

export function validIdentity([namespace, value]: Identity) {
  if (namespace === 'arxiv-author') return /^[\p{L}\p{M}][\p{L}\p{M} .’'\-]{0,119}$/u.test(value);
  if (namespace === 'x') return /^[a-z0-9_]{1,15}$/i.test(value);
  if (namespace === 'github-user') return /^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(value);
  return namespace === 'github-repo' && /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(value);
}

function knownIdentity(db: DatabaseSync, identity: Identity) {
  const [namespace, value] = identityKey(identity);
  return db.prepare(`SELECT t.id, t.tracking_enabled FROM watch_identifier i
    JOIN watch_target t ON t.id = i.target_id WHERE i.namespace = ? AND lower(i.value) = ?
    ORDER BY t.tracking_enabled DESC LIMIT 1`).get(namespace, value);
}

function propose(db: DatabaseSync, proposal: Proposal) {
  if (!proposal.identities.length || proposal.identities.some(identity => !validIdentity(identity))) return;
  if (URL.parse(proposal.url)?.protocol !== 'https:') return;
  const paperId = proposal.itemId && arxivWatchPaper(proposal.url);
  if (paperId && proposal.identities[0][0] === 'arxiv-author') {
    const name = normalizedByline(proposal.identities[0][1]);
    if (paperWatchOwners(db, paperId, name).length) return;
    const oldProposal = db.prepare(`SELECT evidence_ref FROM watch_proposal
      WHERE json_extract(CASE WHEN json_valid(evidence_ref) THEN evidence_ref END, '$.url') LIKE ?`).all('%' + paperId + '%');
    if (oldProposal.some(row => {
      const saved = JSON.parse(String(row.evidence_ref)) as Proposal;
      return arxivWatchPaper(saved.url) === paperId && saved.identities.some(([namespace, value]) =>
        namespace === 'arxiv-author' && normalizedByline(value) === name);
    })) return;
    const id = hash(['follow-paper-author', paperId, name]);
    db.prepare('INSERT INTO watch_proposal (id, reason, evidence_ref) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(id, proposal.reason, JSON.stringify(proposal));
    return;
  }
  if (proposal.identities.every(identity => knownIdentity(db, identity))) return;
  const keys = proposal.identities.map(identityKey);
  const id = hash(['follow', ...keys[0]]);
  // Keep one proposal per identity, including previously dismissed proposals.
  const sameIdentity = db.prepare(`SELECT 1 FROM watch_proposal p,
    json_each(CASE WHEN json_valid(p.evidence_ref) THEN p.evidence_ref END, '$.identities') i
    WHERE i.type = 'array' AND json_extract(i.value, '$[0]') = ?
      AND lower(json_extract(i.value, '$[1]')) = ? LIMIT 1`);
  const existing = keys.some(key => sameIdentity.get(...key));
  if (existing) return;
  db.prepare('INSERT INTO watch_proposal (id, reason, evidence_ref) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(id, proposal.reason, JSON.stringify(proposal));
}

export function seedWatchProposals(db: DatabaseSync) {
  for (const candidate of readJson(join(root, 'config', 'watch-proposals.json')) as Proposal[]) propose(db, candidate);
}

// An unverified handle is a review suggestion, not an identity for collection
// or further author matching. The UUID-independent key also covers retries.
export function proposeSetupAccount(db: DatabaseSync, account: {
  name: string; kind: 'person' | 'organization'; handle: string; evidence: { title: string; url: string }[];
}) {
  const { name, kind, handle } = account;
  assert(validIdentity(['x', handle]), '无效的 X 账号。');
  if (knownIdentity(db, ['x', handle])) return false;
  const source = account.evidence.find(item => URL.parse(item.url)?.protocol === 'https:');
  const proposal: Proposal = { name, identities: [], reason: '请核对 X 账号归属，确认后才会采集。',
    url: source?.url ?? 'https://x.com/' + handle, evidenceTitle: source?.title, pendingX: { handle, kind } };
  const id = hash(['setup-account', handle.toLowerCase()]);
  return db.prepare('INSERT INTO watch_proposal (id, reason, evidence_ref) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(id, proposal.reason, JSON.stringify(proposal)).changes === 1;
}


export function proposeArchivedAuthors(db: DatabaseSync, itemId: string, revisionId: string) {
  const revision = db.prepare('SELECT title, primary_topic_id, event_id FROM event_revision WHERE id = ?').get(revisionId);
  if (!revision || !/^(compiler|runtime|distributed|hardware|infra|models|research-interests)(\/|$)/.test(String(revision.primary_topic_id))) return;
  const sources = db.prepare(`SELECT s.source, s.canonical_url, s.external_id, s.payload_json
    FROM revision_evidence re JOIN source_record s ON s.id = re.source_record_id WHERE re.revision_id = ?
    ORDER BY s.canonical_url`).all(revisionId);
  const eventId = String(revision.event_id);
  const reason = '来自你归档的「' + revision.title + '」。';
  for (const source of sources) {
    const url = String(source.canonical_url);
    const payload = JSON.parse(String(source.payload_json)) as { authors?: unknown; author?: unknown; name?: unknown; verifiedAt?: string };
    if (eventId !== source.source + ':' + source.external_id) continue;
    if (source.source === 'arxiv' && Array.isArray(payload.authors)) {
      for (const author of payload.authors.slice(0, 2)) {
        if (typeof author === 'string') propose(db, { name: author, reason, url, identities: [['arxiv-author', author]], itemId });
      }
    }
    if (typeof payload.author !== 'string') continue;
    const handle = payload.author;
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name : handle;
    const socialAuthor = /^https:\/\/x\.com\/([^/]+)\/status\/\d+$/i.exec(url)?.[1];
    if (source.source === 'x' && payload.verifiedAt && socialAuthor?.toLowerCase() === handle.toLowerCase() &&
      !knownIdentity(db, ['x', handle])?.tracking_enabled) {
      propose(db, { name, reason, url, identities: [['x', handle]], itemId });
    }
  }
}

export function listWatchProposals(db: DatabaseSync) {
  const archivedItem = db.prepare(`SELECT r.title, e.kind, e.id AS event_id, s.source, s.external_id, s.revision_key, s.payload_json
    FROM review_item i JOIN event_revision r ON r.id = i.revision_id JOIN event e ON e.id = r.event_id
    JOIN revision_evidence re ON re.revision_id = r.id JOIN source_record s ON s.id = re.source_record_id
    WHERE i.id = ? AND s.canonical_url = ?`);
  const paperRevision = db.prepare(`SELECT payload_json FROM source_record
    WHERE source = 'arxiv' AND external_id = ? AND revision_key = ?`);
  const paperDetail = db.prepare(`SELECT r.title FROM event e JOIN event_revision r ON r.event_id = e.id
    JOIN review_item i ON i.revision_id = r.id WHERE e.id = ? AND e.kind = 'paper' AND i.state <> 'deleted'
    ORDER BY r.rowid DESC LIMIT 1`);
  const paperTitle = db.prepare(`SELECT json_extract(payload_json, '$.title') AS title FROM source_record
    WHERE source = 'arxiv' AND external_id = ? ORDER BY rowid DESC LIMIT 1`);
  // An archive action inserts its candidates in byline order. Show newer batches first.
  return db.prepare(`WITH pending AS (
      SELECT id, evidence_ref, rowid AS position,
        json_extract(CASE WHEN json_valid(evidence_ref) THEN evidence_ref END, '$.itemId') AS item_id
      FROM watch_proposal
      WHERE state = 'pending' AND json_type(CASE WHEN json_valid(evidence_ref) THEN evidence_ref END, '$.identities') = 'array'
    )
    SELECT id, evidence_ref FROM pending
    ORDER BY CASE WHEN item_id IS NULL THEN position ELSE max(position) OVER (PARTITION BY item_id) END DESC, position`).all()
    .map(row => {
      const proposal = JSON.parse(String(row.evidence_ref)) as Proposal;
      const archivedSources = proposal.itemId ? archivedItem.all(proposal.itemId, proposal.url) : [];
      const source = archivedSources[0];
      const archivedX = source?.source === 'x' ? JSON.parse(String(source.payload_json)) as { author?: string; verifiedAt?: string } : undefined;
      const url = URL.parse(proposal.url);
      const verifiedHost = url?.protocol === 'https:' && !url.username && !url.password;
      const identities = proposal.identities.filter(([namespace, value]) => {
        if (namespace === 'arxiv-author') return validIdentity([namespace, value]);
        if (namespace !== 'x' || !verifiedHost || !validIdentity([namespace, value])) return false;
        // Curated proposals carry a verified account. For archived posts keep the captured author link as proof.
        if (!proposal.itemId) return true;
        const handle = url.hostname === 'x.com' && /^\/([^/]+)\/status\/\d+\/?$/i.exec(url.pathname)?.[1];
        return Boolean(archivedX?.verifiedAt && typeof archivedX.author === 'string' && archivedX.author.toLowerCase() === value.toLowerCase()
          && handle && handle.toLowerCase() === value.toLowerCase());
      });
      const paper = arxivWatchPaper(proposal.url);
      const bylines = identities.filter(([namespace]) => namespace === 'arxiv-author').map(([, name]) => name);
      const paperName = paper && bylines.map(name => verifiedByline(db, paper, name)).find(Boolean);
      const eventId = paper ? 'arxiv:' + paper : undefined;
      const version = /\d{4}\.\d{4,5}(v[1-9]\d*)(?:\.pdf)?\/?$/i.exec(url?.pathname ?? proposal.url)?.[1]?.toLowerCase();
      const tiedPapers = paper ? archivedSources.filter(item => item.kind === 'paper' && item.event_id === eventId
        && item.source === 'arxiv' && item.external_id === paper && (!version || item.revision_key === version)) : [];
      const bylineSource = tiedPapers.length === 1 ? tiedPapers[0]
        : paper && version ? paperRevision.get(paper, version) : undefined;
      const paperAuthorPosition = paperName ? uniqueBylinePosition(bylineSource?.payload_json, bylines) : undefined;
      const detail = eventId ? paperDetail.get(eventId) : undefined;
      const originalTitle = paper ? paperTitle.get(paper)?.title : undefined;
      const evidenceUrl = detail ? '/events/' + encodeURIComponent(eventId!)
        : paper ? 'https://arxiv.org/abs/' + paper : verifiedHost ? url.href : undefined;
      const referenceTitle = String(detail?.title ?? source?.title ?? originalTitle ?? proposal.evidenceTitle ?? '');
      const evidenceTitle = newsTitle(referenceTitle, paper ? 'paper' : String(source?.kind ?? ''))
        || (paper ? 'arXiv ' + paper : evidenceUrl && url ? url.hostname + (url.pathname === '/' ? '' : url.pathname) : undefined);
      const conferencePaper = url && (url.hostname === 'www.usenix.org' || url.hostname === 'usenix.org')
        && /^\/conference\/[^/]+\/presentation\//.test(url.pathname);
      const evidenceLabel = paper || conferencePaper ? '来源论文' : source ? '来源资讯'
        : url && ['github.com', 'raw.githubusercontent.com'].includes(url.hostname) ? '来源项目' : '来源';
      return { ...proposal, identities, id: String(row.id), arxivAvailable: Boolean(paperName), paperName: paperName || undefined, paperAuthorPosition,
        evidenceUrl, evidenceTitle, evidenceLabel };
    }).filter(proposal => proposal.pendingX
      ? validIdentity(['x', proposal.pendingX.handle]) && !knownIdentity(db, ['x', proposal.pendingX.handle])
      : proposal.arxivAvailable || proposal.identities.some(([namespace]) => namespace === 'x'));
}

// An X confirmation alone does not verify a byline. Use that decision only
// when resolving a second explicit approval for the same person and paper.
// In particular, it must not suppress creation of an archive author proposal.
function confirmedAccountOwners(db: DatabaseSync, paper: string, name: string) {
  const rows = db.prepare(`SELECT p.approved_target_id AS id, p.evidence_ref FROM watch_proposal p
    JOIN watch_target t ON t.id = p.approved_target_id AND t.kind = 'person'
    WHERE p.state = 'approved' AND json_extract(CASE WHEN json_valid(p.evidence_ref) THEN p.evidence_ref END,
      '$.pendingX.kind') = 'person' AND p.evidence_ref LIKE ?`).all('%' + paper + '%');
  return rows.flatMap(row => {
    const source = JSON.parse(String(row.evidence_ref)) as Proposal;
    return arxivWatchPaper(source.url) === paper && normalizedByline(source.name) === normalizedByline(name)
      ? [String(row.id)] : [];
  });
}

export function decideWatchProposal(db: DatabaseSync, id: unknown, action: unknown) {
  assert(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), '无效的关注候选');
  assert(action === 'approve' || action === 'confirm-x' || action === 'skip', '无效的关注操作');
  return transaction(db, () => {
    const candidate = listWatchProposals(db).find(proposal => proposal.id === id);
    assert(candidate, '候选已处理或不存在');
    if (action === 'skip') {
      db.prepare("UPDATE watch_proposal SET state = 'skipped' WHERE id = ?").run(id);
      return;
    }
    const pending = candidate.pendingX;
    assert(pending ? action === 'confirm-x' : action === 'approve', '请先确认该 X 账号属于此关注对象。');
    const identities: Identity[] = pending ? [['x', pending.handle]] : candidate.identities.filter(([namespace]) => namespace === 'x');
    const paperName = candidate.paperName;
    const paperId = paperName || pending?.kind === 'person' ? arxivWatchPaper(candidate.url) : undefined;
    const paperOwners = paperId ? paperWatchOwners(db, paperId, paperName ?? candidate.name) : [];
    const accountOwners = paperId ? confirmedAccountOwners(db, paperId, paperName ?? candidate.name) : [];
    const xOwners = db.prepare("SELECT target_id FROM watch_identifier WHERE namespace = 'x' AND lower(value) = ?");
    const existing = new Set([...paperOwners.map(owner => owner.id), ...accountOwners, ...identities.flatMap(([, handle]) =>
      xOwners.all(handle.toLowerCase()).map(row => String(row.target_id)))]);
    assert(existing.size <= 1, '这些身份已归属不同对象，请在关注名单中手动核对。');
    const target = [...existing][0] ?? 'watch:' + id;
    // X tracking is a target-wide switch. Adding another handle to this target
    // would also turn on an existing, deliberately paused account.
    if (existing.size && identities.length) {
      const handles = db.prepare("SELECT lower(value) AS handle FROM watch_identifier WHERE target_id = ? AND namespace = 'x'")
        .all(target).map(row => row.handle);
      assert(!handles.length || identities.every(([, handle]) => handles.includes(handle.toLowerCase())),
        '此关注对象已关联其他 X 账号，请在关注名单中手动核对，原有采集设置未变。');
    }
    const previous = db.prepare(`SELECT t.kind, t.tracking_enabled, s.removed, s.arxiv_enabled, s.arxiv_name, s.arxiv_aliases_json
      FROM watch_target t LEFT JOIN watch_target_setting s ON s.target_id = t.id WHERE t.id = ?`).get(target);
    assert(!pending || !previous || previous.kind === pending.kind, '该账号已关联其他类型的对象。');
    assert(!paperName || !previous || previous.kind === 'person', '论文署名只能绑定到作者个人。');
    const canonicalName = typeof previous?.arxiv_name === 'string' ? previous.arxiv_name : paperName;
    assert(paperOwners.some(owner => owner.id === target) || !paperName || !canonicalName || normalizedByline(canonicalName) === normalizedByline(paperName),
      '该 X 账号已绑定其他论文署名，请检查关注条目。');
    const aliases = JSON.parse(String(previous?.arxiv_aliases_json ?? '[]')) as string[];
    if (paperName && canonicalName && normalizedByline(paperName) !== normalizedByline(canonicalName)
      && !aliases.some(name => normalizedByline(name) === normalizedByline(paperName))) aliases.push(paperName);
    // A previously removed object can be followed again from the current proof, while a paused source stays paused on a merge.
    const preserving = previous && previous.removed !== 1;
    const enableX = pending || !preserving ? identities.length > 0 : previous.tracking_enabled === 1;
    const enablePaper = preserving && previous.arxiv_enabled != null ? Number(previous.arxiv_enabled)
      : paperName ? 1 : previous?.removed === 1 ? 0 : null;
    db.prepare(`INSERT INTO watch_target (id, kind, name, tracking_enabled) VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET tracking_enabled = excluded.tracking_enabled,
        name = CASE WHEN ? THEN excluded.name ELSE name END`)
      .run(target, pending?.kind ?? 'person', canonicalName ?? candidate.name, Number(enableX), Number(Boolean(paperName)));
    db.prepare(`INSERT INTO watch_target_setting (target_id, removed, arxiv_enabled, arxiv_name, arxiv_paper_id, arxiv_aliases_json)
      VALUES (?, 0, ?, ?, ?, ?)
      ON CONFLICT(target_id) DO UPDATE SET removed = 0, arxiv_enabled = excluded.arxiv_enabled,
        arxiv_name = COALESCE(arxiv_name, excluded.arxiv_name), arxiv_paper_id = COALESCE(arxiv_paper_id, excluded.arxiv_paper_id),
        arxiv_aliases_json = excluded.arxiv_aliases_json`).run(target, enablePaper, canonicalName ?? null, paperId ?? null, JSON.stringify(aliases));
    const addIdentity = db.prepare('INSERT INTO watch_identifier VALUES (?, ?, ?, ?)');
    for (const identity of identities) {
      if (knownIdentity(db, identity)) continue;
      addIdentity.run(...identity, target, pending ? 'https://x.com/' + pending.handle : candidate.url);
    }
    db.prepare("UPDATE watch_proposal SET state = 'approved', approved_target_id = ? WHERE id = ?").run(target, id);
    enqueueWatchEnrichment(db, target, { mayEnableX: !previous });
  });
}

export function approvedWatchIdentities(db: DatabaseSync) {
  return db.prepare(`SELECT DISTINCT i.namespace, i.value, t.id AS targetId, t.kind, t.name
    FROM watch_identifier i JOIN watch_target t ON t.id = i.target_id
    JOIN watch_proposal p ON p.approved_target_id = t.id WHERE p.state = 'approved' AND t.tracking_enabled = 1
    ORDER BY i.namespace, i.value`).all().map(row => ({
    namespace: String(row.namespace), value: String(row.value), targetId: String(row.targetId),
    kind: String(row.kind), name: String(row.name),
  }));
}
