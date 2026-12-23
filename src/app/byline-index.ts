import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { folded } from '../core/search.js';
import { institutionDisplayNames, storedPaperAuthorEvidence, verifiedPaperAuthorId } from './paper-credits.js';
import { paperInstitutions, paperSignature, parsePaperReading } from './paper-reading.js';
import { printedAuthorNames } from '../collectors/paper-pdf.js';

type Role = 'author' | 'organization';
type Signature = { name: string; role: Role; revision?: string; target?: string; orcid?: string; alex?: string };
type Names = {
  authors: string[]; affiliations: string[];
  evidence: ReturnType<typeof storedPaperAuthorEvidence>;
  unindexed?: { date: string; authors: string[]; byline: NonNullable<ReturnType<typeof parsePaperReading>['html']>['byline'] };
};
type Option = { id: string; ids: string[]; name: string; revisions: Set<string> };

// These aliases are for filtering only. Highlighting is a separate editorial decision.
const companies = [
  ['AMD', 'Advanced Micro Devices'], ['NVIDIA', '英伟达'], ['Alibaba', '阿里云', '阿里巴巴'],
  ['Tencent', '腾讯'], ['Huawei', '华为'], ['Google', '谷歌'], ['Microsoft', '微软'],
  ['IBM', 'International Business Machines'], ['OpenAI'], ['MiniMax'], ['Arm Ltd.'], ['TeleAI', '中国电信人工智能研究院'],
].map(([name, ...aliases]) => ({ name, pattern: new RegExp([name, ...aliases].map(alias => {
  if (!/[a-z]/i.test(alias)) return alias;
  return '(?<![\\p{Script=Latin}\\p{N}])' + alias.replaceAll('.', '\\.') + '(?![\\p{Script=Latin}\\p{N}])';
}).join('|'), 'iu') }));

// A search for an alias such as 微软 should use the Microsoft facet. A longer
// query such as Microsoft Research must still match the specific affiliation.
export function organizationFilterName(value: string) {
  return companies.find(company => company.pattern.exec(value)?.[0].length === value.length)?.name
    ?? institutionDisplayNames.get(folded(value)) ?? value;
}

function organizations(value: string) {
  const names = companies.filter(c => c.pattern.test(value)).map(c => c.name);
  const display = institutionDisplayNames.get(folded(value)) ?? value;
  // Preserve the other institution in joint bylines such as Stanford University & NVIDIA.
  if (!names.length || /[&;；]|\b(?:university|institute)\b|大学/i.test(value)) names.push(display);
  return names;
}

function names(values: unknown) {
  if (!Array.isArray(values)) return [];
  const result = new Map<string, string>();
  for (const name of values) if (typeof name === 'string' && name.trim() && !result.has(folded(name)))
    result.set(folded(name), name.trim().replace(/\s+/g, ' '));
  return [...result.values()];
}

function single(values: (string | undefined)[]) {
  const distinct = new Set(values.filter((v): v is string => !!v));
  return distinct.size === 1 ? [...distinct][0] : undefined;
}

function options(signatures: Signature[]) {
  // Evidence can link a verified OpenAlex author and an ORCID. Do not infer such
  // a link from spelling alone, or use an ambiguous cross-reference.
  const orcids = new Map<string, Set<string>>();
  for (const { alex, orcid } of signatures) if (alex && orcid) {
    const links = orcids.get(alex) ?? new Set<string>();
    links.add(orcid);
    orcids.set(alex, links);
  }
  const groups = new Map<string, Map<string, Signature[]>>();
  for (const row of signatures) {
    const key = folded(row.name);
    const identity = row.orcid ?? (row.alex && single([...(orcids.get(row.alex) ?? [])])) ?? row.alex ?? '';
    const byId = groups.get(key) ?? new Map<string, Signature[]>();
    const bucket = byId.get(identity) ?? [];
    bucket.push(row);
    byId.set(identity, bucket);
    groups.set(key, byId);
  }
  const result: Option[] = [];
  for (const [key, byId] of groups) {
    // A single ORCID and a single OpenAlex ID are not conflicting identifiers.
    // Keep the name filter without claiming they describe a verified identity.
    const all = [...byId.values()].flat();
    const distinct = new Set(all.map(r => r.alex).filter(Boolean)).size > 1 ||
      new Set(all.map(r => r.orcid).filter(Boolean)).size > 1;
    for (const [identity, rows] of distinct ? byId : [['', all] as const]) {
      const ids = [...new Set(rows.flatMap(row => row.target ? [row.target] : []))];
      ids.push('credit:' + hash([rows[0].role, key, identity]));
      const revisions = new Set(rows.flatMap(row => row.revision ? [row.revision] : []));
      const name = rows[0].name + (distinct ? ' · ' + (identity || '身份待核实') : '');
      result.push({ id: ids[0], name, ids, revisions });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function build(db: DatabaseSync) {
  const authors: Signature[] = [];
  const institutions: Signature[] = [];
  const credits = new Map<string, Names>();
  const archived = new Set<string>();
  const targets = new Map<string, Signature>();
  const add = (row: Signature) => {
    if (row.role === 'author') authors.push(row);
    else for (const name of organizations(row.name)) institutions.push({ ...row, name });
  };
  const watch = db.prepare(`
    SELECT w.id, w.name, w.kind, w.tracking_enabled,
      MAX(CASE WHEN i.namespace = 'openalex-author' THEN i.value END) alex,
      MAX(CASE WHEN i.namespace = 'orcid' THEN i.value END) orcid
    FROM watch_target w LEFT JOIN watch_identifier i ON i.target_id = w.id
    WHERE w.kind IN ('person', 'organization', 'team') GROUP BY w.id ORDER BY w.tracking_enabled DESC, w.id`).all();
  for (const w of watch) {
    const row: Signature = { name: String(w.name), role: w.kind === 'person' ? 'author' : 'organization',
      target: String(w.id), alex: w.alex ? String(w.alex) : undefined, orcid: w.orcid ? String(w.orcid) : undefined };
    targets.set(String(w.id), row);
    if (w.tracking_enabled) add(row);
  }
  const links = new Map<string, Signature[]>();
  for (const row of db.prepare(`SELECT t.*, i.state FROM effective_revision_target t
      JOIN review_item i ON i.revision_id = t.revision_id WHERE i.state <> 'deleted' AND t.role IN ('author','organization')`).all()) {
    const target = targets.get(String(row.target_id));
    if (!target || target.role !== row.role) continue;
    const revision = String(row.revision_id);
    if (row.state === 'archived') archived.add(revision);
    const items = links.get(revision) ?? [];
    items.push(target);
    links.set(revision, items);
  }
  const papers = db.prepare(`SELECT r.id, r.event_id, r.revision_key, r.summary_json, i.state, a.snapshot_json, edit.data_json,
      p.evidence_json, json_extract(s.payload_json, '$.authors') AS authors,
      json_extract(s.payload_json, '$.history[0].submittedAt') AS submitted
    FROM event_revision r JOIN event e ON e.id = r.event_id JOIN review_item i ON i.revision_id = r.id
    LEFT JOIN archive_entry a ON a.review_item_id = i.id AND i.state = 'archived'
    LEFT JOIN entry_edit edit ON edit.revision_id = r.id
    LEFT JOIN paper_reading p ON p.revision_id = r.id
    LEFT JOIN source_record s ON s.source = 'arxiv' AND r.event_id LIKE 'arxiv:%'
      AND s.external_id = substr(r.event_id, 7) AND s.revision_key = r.revision_key
      AND EXISTS (SELECT 1 FROM revision_evidence v WHERE v.revision_id = r.id AND v.source_record_id = s.id)
    WHERE e.kind = 'paper' AND i.state <> 'deleted'`).iterate();
  for (const row of papers) {
    const revision = String(row.id);
    if (row.state === 'archived') archived.add(revision);
    const linked = links.get(revision) ?? [];
    const fallback = (role: Role) => linked.filter(t => t.role === role).map(t => t.name);
    const summary = JSON.parse(String(row.summary_json));
    const background = (row.snapshot_json && JSON.parse(String(row.snapshot_json)).summary || summary).background ?? {};
    const edit = row.data_json && JSON.parse(String(row.data_json)).entities;
    const reading = row.evidence_json ? parsePaperReading(String(row.evidence_json)) : undefined;
    const { byline, affiliations } = paperSignature(reading);
    const metadata = reading?.metadata?.authors;
    const reported = Array.isArray(background.authors) ? background.authors.map((a: unknown) => {
      if (!a || typeof a !== 'object') return a;
      const author = a as { name?: string; targetId?: string };
      return author.name ?? targets.get(author.targetId ?? '')?.name;
    }) : [];
    const roster = metadata?.length ? metadata : names(row.authors ? JSON.parse(String(row.authors)) : []);
    const pdf = summary.pdfByline;
    const signed = pdf?.url === 'https://arxiv.org/pdf/' + String(row.event_id).slice(6) + row.revision_key
      ? printedAuthorNames(roster, pdf.authorLine) ?? roster : roster;
    const primary = signed?.length ? signed : reported.length ? reported : byline.length ? byline.map(p => p.name) : fallback('author');
    const raw = [...byline.flatMap(p => p.affiliations), ...affiliations];
    const reportedOrgs = names([...names(background.affiliations), background.organization]);
    const evidence = storedPaperAuthorEvidence(summary.authorEvidence, reading?.authorEvidence);
    const date = reading?.metadata?.firstDate ?? evidence[0]?.date
      ?? (typeof row.submitted === 'string' ? row.submitted.slice(0, 10) : undefined);
    const unindexed = date && signed.length ? { date, authors: signed, byline } : undefined;
    const legacy = reportedOrgs.length ? reportedOrgs : fallback('organization');
    const item = { evidence, unindexed, authors: names(edit?.author ?? primary), affiliations: names(edit?.organization ??
      (raw.length ? raw : paperInstitutions(legacy, primary))) };
    credits.set(revision, item);
    const identities = evidence.flatMap(e => e.identities);
    for (const name of item.authors) {
      const orcid = single(byline.filter(p => folded(p.name) === folded(name)).map(p => p.orcid));
      const alex = single(identities.filter(p => folded(p.name) === folded(name))
        .map(p => verifiedPaperAuthorId(p.authorId, p.paper).split('/').at(-1)));
      add({ role: 'author', name, revision, orcid, alex });
    }
    for (const name of item.affiliations) add({ role: 'organization', name, revision });
  }
  for (const [revision, rows] of links) for (const row of rows) {
    // Keep existing links usable, but an outdated link may not override the displayed byline.
    add(credits.has(revision) ? row : { ...row, revision });
  }
  return { credits, archived, author: options(authors), organization: options(institutions) };
}

// Rebuild from the active database, including read-only snapshots. Never add a
// signature to the watch list. Uncommitted reads cannot survive a rollback.
const cache = new WeakMap<DatabaseSync, { stamp: string; index: ReturnType<typeof build> }>();
export function bylineIndex(db: DatabaseSync) {
  if (db.isTransaction) {
    cache.delete(db);
    return build(db);
  }
  const version = db.prepare('SELECT total_changes() writes, data_version FROM pragma_data_version').get()!;
  const stamp = String(version.writes) + '/' + version.data_version;
  const cached = cache.get(db);
  if (cached?.stamp === stamp) return cached.index;
  const index = build(db);
  cache.set(db, { stamp, index });
  return index;
}

export function creditRevisions(db: DatabaseSync, role: Role, id?: string) {
  if (!id) return null;
  const revisions = bylineIndex(db)[role].find(option => option.ids.includes(id))?.revisions;
  return JSON.stringify([...(revisions ?? [])]);
}

