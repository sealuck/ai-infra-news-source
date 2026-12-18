import assert from 'node:assert/strict';
import { paperSignature, parsePaperReading } from './paper-reading.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash, readJson } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { root, transaction } from '../db/connection.js';
import { eventLink } from './news-policy.js';
import { enqueueWatchEnrichment } from './watch-enrichment.js';
import { arxivWatchPaper, normalizedByline, paperWatchOwners, validIdentity, verifiedByline, watchNamespaces, type Identity } from './watch-proposals.js';
import { submittedCategories } from './tracking-categories.js';

const curatedNotes = new Map((readJson(join(root, 'config', 'watch-proposals.json')) as
  { reason: string; url: string; identities: Identity[]; organization?: string }[]).flatMap(proposal =>
  proposal.identities.map(([namespace, value]) => [namespace + ':' + value.toLowerCase(), proposal] as const)));
const legacyAuthorIds = (readJson(join(root, 'config', 'paper-interests.json')) as
  { channels: { authors: { targetIds: string[] } } }).channels.authors.targetIds;

interface WatchTarget {
  id: string;
  kind: string;
  name: string;
  trackingEnabled: boolean;
  added?: boolean;
  removed?: boolean;
  arxivTracking?: boolean;
  arxivName?: string;
  arxivPaper?: string;
  arxivAliases?: string[];
}

export interface WatchCatalog {
  targets: WatchTarget[];
  identifiers: { targetId: string; namespace: string; value: string; sourceUrl: string }[];
}

export function watchCatalog(db?: DatabaseSync): WatchCatalog {
  if (!db || !db.prepare('SELECT 1 FROM watch_target LIMIT 1').get()) {
    return readJson(join(root, 'config', 'watchlist.seed.json')) as WatchCatalog;
  }
  const paperSettings = db.prepare("SELECT 1 FROM pragma_table_info('watch_target_setting') WHERE name = 'arxiv_enabled'").get();
  const paperFields = paperSettings ? ', s.arxiv_enabled, s.arxiv_name, s.arxiv_paper_id, s.arxiv_aliases_json' : '';
  return {
    targets: db.prepare(`SELECT t.id, t.kind, t.name, t.tracking_enabled, s.removed${paperFields},
      EXISTS (SELECT 1 FROM watch_proposal p WHERE p.approved_target_id = t.id) AS approved
      FROM watch_target t LEFT JOIN watch_target_setting s ON s.target_id = t.id
      ORDER BY t.tracking_enabled DESC, t.name COLLATE NOCASE, t.id`).all().map(row => ({
        id: String(row.id), kind: String(row.kind), name: String(row.name), trackingEnabled: row.tracking_enabled === 1,
        added: row.approved === 1 || String(row.id).startsWith('manual:'),
        removed: row.removed === 1,
        arxivTracking: typeof row.arxiv_enabled === 'number' ? row.arxiv_enabled === 1 : undefined,
        arxivName: typeof row.arxiv_name === 'string' ? row.arxiv_name : undefined,
        arxivPaper: typeof row.arxiv_paper_id === 'string' ? row.arxiv_paper_id : undefined,
        arxivAliases: typeof row.arxiv_aliases_json === 'string' ? JSON.parse(row.arxiv_aliases_json) as string[] : undefined,
      })),
    identifiers: db.prepare('SELECT * FROM watch_identifier ORDER BY namespace, value').all().map(row => ({
      targetId: String(row.target_id), namespace: String(row.namespace), value: String(row.value), sourceUrl: String(row.source_url),
    })),
  };
}

export function arxivWatchEnabled(target: WatchTarget, configuredIds = legacyAuthorIds) {
  return target.kind === 'person' && !target.removed
    && (target.arxivTracking ?? (configuredIds.includes(target.id) && target.trackingEnabled));
}

export function watchAuthorProfile(target: WatchTarget, identities: WatchCatalog['identifiers'], configured = legacyAuthorIds.includes(target.id)) {
  if (target.kind !== 'person') return undefined;
  const byline = identities.filter(identity => identity.namespace === 'arxiv-author');
  const name = target.arxivName ?? byline[0]?.value ?? (configured ? target.name : undefined);
  if (!name) return undefined;
  const aliases = distinctBylines([...byline.map(identity => identity.value), ...target.arxivAliases ?? []])
    .filter(alias => normalizedByline(alias) !== normalizedByline(name));
  const anchorPaper = target.arxivPaper ?? byline.map(identity => arxivWatchPaper(identity.sourceUrl)).find(Boolean);
  const openAlexId = identities.find(identity => identity.namespace === 'openalex-author')?.value;
  const orcid = identities.find(identity => identity.namespace === 'orcid')?.value;
  return { name, aliases, anchorPaper, openAlexId, orcid };
}

function distinctBylines(names: string[]) {
  return [...new Map(names.map(name => [normalizedByline(name), name.trim()])).values()];
}

function suppliedOpenAlexId(value: string) {
  const id = /^(?:https:\/\/(?:openalex\.org\/|api\.openalex\.org\/authors\/))?(A[1-9]\d{0,18})\/?$/i.exec(value)?.[1];
  assert(id, '请填写有效的 OpenAlex 作者 ID。');
  return id.toUpperCase();
}

type WatchPaperLinks = { originLink?: { href: string } | null; arxivPaper?: string };

export function watchNoteReferences(note: string, target?: WatchPaperLinks) {
  const paperIds = new Set([target?.arxivPaper, arxivWatchPaper(target?.originLink?.href ?? '')]);
  const references = new Map<string, { title: string; url: string }>();
  const matchingPaper = (url: string) => {
    const id = arxivWatchPaper(url.replace(/^http:/i, 'https:'));
    return id && paperIds.has(id) ? id : undefined;
  };
  const lines = note.split(/\r?\n/).flatMap(line => {
    const trimmed = line.trim();
    const markdown = /^\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)$/iu.exec(trimmed);
    const plain = /^(?:(.*?)(?:\s*[：:]\s*|\s+))?(https?:\/\/\S+)$/iu.exec(trimmed);
    const link = markdown ?? plain;
    const [ , caption = '', url = ''] = link ?? [];
    const id = matchingPaper(url);
    if (!id || /https?:\/\//i.test(caption)) {
      if (!/https?:\/\//i.test(line)) return [line];
      const inline = line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)|https?:\/\/[^\s<>()[\]"，。；：！？、]+/giu,
        (link, label: string | undefined, address: string | undefined) => {
          const bare = link.replace(/[.,;!?]+$/, '');
          return matchingPaper(address ?? bare) ? label ?? link.slice(bare.length) : link;
        });
      return [inline];
    }
    const paper = /^(.{1,80}?)\s+(?:原论文|论文(?:原文)?)(及.+)?$/u.exec(caption);
    const title = paper?.[1] ?? /^(.{1,80}?)\s+合作者$/u.exec(caption)?.[1] ?? (markdown ? caption : undefined);
    if (title && !references.has(id)) references.set(id, { title, url });
    return markdown || !caption || (paper && !paper[2]) ? [] : [caption];
  });
  return { note: lines.join('\n'), references };
}

export function editableWatchTargets(db: DatabaseSync) {
  const catalog = watchCatalog(db);
  const settings = new Map(db.prepare('SELECT * FROM watch_target_setting').all().map(row => [String(row.target_id), row]));
  const affiliations = new Map<string, string[]>();
  for (const row of db.prepare(`SELECT r.from_target_id, t.name FROM watch_relation r JOIN watch_target t ON t.id = r.to_target_id
    WHERE r.kind = 'affiliation' AND t.kind = 'organization' AND r.valid_to IS NULL ORDER BY t.name`).all()) {
    const target = String(row.from_target_id);
    const names = affiliations.get(target) ?? [];
    names.push(String(row.name));
    affiliations.set(target, names);
  }
  const origins = new Map(db.prepare(`SELECT p.approved_target_id, p.reason, p.evidence_ref, e.kind, e.id AS event_id, r.title, reading.evidence_json
    FROM watch_proposal p LEFT JOIN review_item i ON i.id = json_extract(p.evidence_ref, '$.itemId')
    LEFT JOIN event_revision r ON r.id = i.revision_id LEFT JOIN event e ON e.id = r.event_id
    LEFT JOIN paper_reading reading ON reading.revision_id = r.id
    WHERE p.state = 'approved' AND json_valid(p.evidence_ref) ORDER BY p.rowid`).all()
    .map(row => [String(row.approved_target_id), row]));
  const readablePaper = db.prepare(`SELECT e.id, r.title FROM event e
    JOIN event_revision r ON r.event_id = e.id JOIN review_item i ON i.revision_id = r.id
    WHERE e.id = ? AND e.kind = 'paper' AND i.state <> 'deleted' ORDER BY r.rowid DESC LIMIT 1`);
  const paperTitle = db.prepare(`SELECT json_extract(payload_json, '$.title') AS title FROM source_record
    WHERE source = 'arxiv' AND external_id = ? ORDER BY rowid DESC LIMIT 1`);
  return catalog.targets.flatMap(target => {
    const setting = settings.get(target.id);
    if (setting?.removed === 1) return [];
    const targetIdentifiers = catalog.identifiers.filter(item => item.targetId === target.id);
    const identities = targetIdentifiers.filter(item => watchNamespaces.some(key => key === item.namespace));
    const website = targetIdentifiers.find(item => item.namespace === 'website')?.value;
    const profile = watchAuthorProfile(target, targetIdentifiers);
    if (!identities.length && !setting) return [];
    const origin = origins.get(target.id);
    const manual = target.id.startsWith('manual:');
    const curated = manual ? undefined : identities.map(item =>
      curatedNotes.get(item.namespace + ':' + item.value.toLowerCase())).find(item => item);
    const url = URL.parse((origin ? JSON.parse(String(origin.evidence_ref)).url : curated?.url)
      ?? (profile?.anchorPaper ? 'https://arxiv.org/abs/' + profile.anchorPaper : ''));
    const linkedId = url && eventLink(url.href);
    const arxivId = linkedId?.startsWith('arxiv:') ? linkedId.slice(6) : null;
    const isPaper = origin?.kind === 'paper' || Boolean(arxivId);
    const source = isPaper ? '来源于论文'
      : origin?.event_id ? '来源于资讯' : url?.hostname === 'github.com' || url?.hostname === 'raw.githubusercontent.com' ? '来源于项目' : origin ? '来源于资讯'
        : manual ? '手动添加' : '项目预置';
    const reason = String(origin?.reason ?? curated?.reason ?? '');
    const eventTitle = newsTitle(String(origin?.title ?? ''), String(origin?.kind ?? ''));
    const paperId = origin?.kind === 'paper' ? String(origin.event_id) : arxivId ? linkedId : null;
    const paper = paperId ? readablePaper.get(paperId) : undefined;
    const arxivTitle = arxivId ? newsTitle(String(paperTitle.get(arxivId)?.title ?? ''), 'paper') : '';
    const originLink = paper
      ? { href: '/events/' + encodeURIComponent(String(paper.id)), label: '来源论文', title: newsTitle(String(paper.title), 'paper') }
      : url?.protocol === 'https:'
        ? { href: url.href, label: isPaper ? '论文原文' : eventTitle ? '资讯原文' : source === '来源于项目' ? '来源项目' : '关注依据',
          title: eventTitle || arxivTitle || (arxivId ? 'arXiv ' + arxivId : url.hostname) }
        : null;
    const note = String(setting?.note ?? (originLink && /^来自你归档的「.*」。$/s.test(reason) ? '' : reason));
    const categories = JSON.parse(String(setting?.categories_json ?? '[]')) as string[];
    const paperNames = new Set([target.name, ...profile ? [profile.name, ...profile.aliases] : []].map(normalizedByline));
    const byline = origin?.evidence_json ? paperSignature(parsePaperReading(String(origin.evidence_json))).byline : undefined;
    const signed = byline?.find(person => paperNames.has(normalizedByline(person.name)))?.affiliations;
    const established = affiliations.get(target.id) ?? signed ?? [];
    const organization = String(setting?.organization ?? (established.length ? [...new Set(established)].join(' · ') : curated?.organization ?? ''));
    const result = { ...target, identities, source, note, categories, organization, website, originLink,
      arxivEnabled: arxivWatchEnabled(target), arxivName: profile?.name, arxivAliases: profile?.aliases ?? [],
      orcid: profile?.orcid?.replace(/^https:\/\/orcid\.org\//i, ''),
      arxivPaper: profile?.anchorPaper, arxivTitle: profile?.anchorPaper === arxivId ? arxivTitle
        : profile?.anchorPaper ? newsTitle(String(paperTitle.get(profile.anchorPaper)?.title ?? ''), 'paper') : '', openAlexId: profile?.openAlexId };
    return [{ ...result, version: hash(result) }];
  });
}

function submittedXAccounts(form: URLSearchParams) {
  const values = (form.get('x') ?? '').split(/[\r\n,，]+/).map(line => line.normalize('NFKC').trim().replace(/^@/, ''));
  return [...new Map(values.filter(Boolean).map(value => [value.toLowerCase(), value])).values()];
}

export function saveWatchTarget(db: DatabaseSync, form: URLSearchParams) {
  const requestedId = form.get('id');
  const newKind = form.get('kind');
  const note = form.get('note')?.trim();
  const organization = form.get('organization')?.trim();
  const categories = form.has('customCategory') || form.has('category') ? JSON.stringify(submittedCategories(form)) : null;
  assert(note === undefined || note.length <= 1200, '备注最多 1200 个字符。');
  assert(organization === undefined || organization.length <= 180, '组织名称最多 180 个字符。');
  const accounts = submittedXAccounts(form);
  const hasChannels = form.has('watchChannels');
  const arxivEnabled = hasChannels ? form.has('arxivEnabled') : undefined;
  const xEnabled = form.has('enabled');
  const paperInput = form.get('arxivPaper')?.trim();
  const signature = form.get('arxivName')?.trim();
  const openAlexInput = form.get('openAlexId')?.trim();
  assert((requestedId || accounts.length || arxivEnabled) && accounts.length <= 20
    && accounts.every(value => validIdentity(['x', value])), '请选择来源并填写有效的 X 用户名或论文署名。');
  return transaction(db, () => {
    const previous = requestedId ? editableWatchTargets(db).find(target => target.id === requestedId) : undefined;
    assert(!requestedId || (previous && previous.version === form.get('version')), '该关注对象已更新，请刷新后重试。');
    let storedNote = note;
    if (previous && note !== undefined) {
      // Keep the citation captions when the user edits the visible note above the links.
      const existing = watchNoteReferences(previous.note, previous);
      if (note === existing.note.trim()) storedNote = previous.note;
      else if (existing.references.size) {
        const submitted = watchNoteReferences(note, previous);
        const retained = [...existing.references].filter(([id]) => !submitted.references.has(id))
          .map(([, { title, url }]) => title + ' 论文 ' + url);
        storedNote = [note, ...retained].filter(Boolean).join('\n');
      }
    }
    const name = previous?.name ?? form.get('name')?.trim();
    assert(name && name.length <= 120, '请填写关注名称，最多 120 个字符。');
    const kind = previous?.kind ?? newKind;
    assert(kind && ['person', 'project', 'team', 'organization'].includes(kind), '请选择关注对象类型。');
    const changedProof = Boolean(paperInput && (arxivWatchPaper(paperInput) !== previous?.arxivPaper
      || signature && normalizedByline(signature) !== normalizedByline(previous?.arxivName ?? '')));
    assert(!signature || paperInput || normalizedByline(signature) === normalizedByline(previous?.arxivName ?? ''),
      '修改作者署名时请选择一篇库内的 arXiv 论文。');
    const paperId = changedProof ? arxivWatchPaper(paperInput!) : previous?.arxivPaper;
    const paperName = changedProof && paperId ? verifiedByline(db, paperId, signature || name) : previous?.arxivName;
    assert(!changedProof || (kind === 'person' && paperId && paperName), '请填写库内的 arXiv 论文，并使用论文上的完整署名。');
    assert(!arxivEnabled || (kind === 'person' && paperName), '启用 arXiv 跟踪前，请用库内论文核对作者署名。');
    assert(requestedId || !hasChannels || xEnabled || arxivEnabled, '请至少选择一种采集来源。');
    assert(!hasChannels || !xEnabled || (form.has('x') ? accounts.length : previous?.identities.some(identity => identity.namespace === 'x')),
      '启用 X 跟踪前，请填写有效的 X 用户名。');
    const aliases = distinctBylines([...(form.has('arxivAliases') ? (form.get('arxivAliases') ?? '').split(/\r?\n/) : previous?.arxivAliases ?? []),
      ...(changedProof && previous?.arxivName ? [previous.arxivName] : [])])
      .filter(alias => alias && normalizedByline(alias) !== normalizedByline(paperName ?? ''));
    assert(aliases.length <= 20 && aliases.every(alias => validIdentity(['arxiv-author', alias])), '最多可填写 20 个有效的作者署名。');
    const openAlexId = openAlexInput ? suppliedOpenAlexId(openAlexInput) : undefined;
    assert(!openAlexId || (kind === 'person' && paperName), '绑定 OpenAlex 作者前，请核对论文署名。');
    const removed = db.prepare(`SELECT i.target_id FROM watch_identifier i JOIN watch_target_setting s ON s.target_id = i.target_id
      WHERE s.removed = 1 AND i.namespace = ? AND lower(i.value) = ?`);
    const matching = new Set(requestedId ? [] : accounts.flatMap(value => removed.all('x', value.toLowerCase())
      .map(row => String(row.target_id))));
    if (changedProof && paperId && paperName) {
      for (const owner of paperWatchOwners(db, paperId, paperName)) {
        if (owner.id === requestedId) continue;
        assert(!requestedId && owner.removed, '这篇论文的该作者已在关注名单中。');
        matching.add(owner.id);
      }
    }
    assert(matching.size <= 1, '这些标识来自不同的已移除对象，请分别添加。');
    const id = requestedId ?? [...matching][0] ?? 'manual:' + randomUUID();
    db.prepare(`INSERT INTO watch_target VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, tracking_enabled = excluded.tracking_enabled`).run(id, kind, paperName ?? name, Number(xEnabled));
    const tracked = arxivEnabled === undefined ? null : Number(arxivEnabled);
    db.prepare(`INSERT INTO watch_target_setting (target_id, note, removed, categories_json, organization, arxiv_enabled)
      VALUES (?, ?, 0, COALESCE(?, '[]'), ?, ?)
      ON CONFLICT(target_id) DO UPDATE SET note = COALESCE(excluded.note, note), removed = 0,
        categories_json = COALESCE(?, categories_json), organization = COALESCE(excluded.organization, organization),
        arxiv_enabled = COALESCE(excluded.arxiv_enabled, arxiv_enabled)`)
      .run(id, storedNote ?? null, categories, requestedId ? organization ?? null : organization || null, tracked, categories);
    if (changedProof || form.has('arxivAliases')) {
      db.prepare('UPDATE watch_target_setting SET arxiv_name = ?, arxiv_paper_id = ?, arxiv_aliases_json = ? WHERE target_id = ?')
        .run(paperName ?? null, paperId ?? null, JSON.stringify(aliases), id);
    }
    if (form.has('x')) {
      const owned = new Set(accounts.map(value => value.toLowerCase()));
      const remove = db.prepare("DELETE FROM watch_identifier WHERE namespace = 'x' AND value = ? AND target_id = ?");
      const previousAccounts = db.prepare("SELECT value FROM watch_identifier WHERE namespace = 'x' AND target_id = ?").all(id);
      for (const { value } of previousAccounts) {
        if (!owned.has(String(value).toLowerCase())) remove.run(value, id);
      }
    }
    const existing = db.prepare("SELECT target_id FROM watch_identifier WHERE namespace = 'x' AND lower(value) = ?");
    const insert = db.prepare("INSERT INTO watch_identifier VALUES ('x', ?, ?, ?)");
    for (const value of accounts) {
      const found = existing.get(value.toLowerCase());
      assert(!found || found.target_id === id, '该标识已在其他关注对象中使用：' + value);
      if (!found) insert.run(value, id, 'https://x.com/' + value);
    }
    if (form.has('openAlexId') && openAlexId !== previous?.openAlexId) {
      db.prepare("DELETE FROM watch_identifier WHERE namespace = 'openalex-author' AND target_id = ?").run(id);
      if (openAlexId) {
        const owner = db.prepare("SELECT target_id FROM watch_identifier WHERE namespace = 'openalex-author' AND value = ?").get(openAlexId);
        assert(!owner, '该 OpenAlex ID 已绑定到其他关注对象。');
        db.prepare("INSERT INTO watch_identifier VALUES ('openalex-author', ?, ?, ?)").run(openAlexId, id, 'https://openalex.org/' + openAlexId);
      }
    }
    enqueueWatchEnrichment(db, id);
    return id;
  });
}

export function removeWatchTarget(db: DatabaseSync, form: URLSearchParams) {
  transaction(db, () => {
    const target = editableWatchTargets(db).find(item => item.id === form.get('id'));
    assert(target && target.version === form.get('version'), '该关注对象已更新，请刷新后重试。');
    db.prepare('UPDATE watch_target SET tracking_enabled = 0 WHERE id = ?').run(target.id);
    db.prepare(`INSERT INTO watch_target_setting (target_id, removed, arxiv_enabled) VALUES (?, 1, 0)
      ON CONFLICT(target_id) DO UPDATE SET removed = 1, arxiv_enabled = 0`).run(target.id);
  });
}
