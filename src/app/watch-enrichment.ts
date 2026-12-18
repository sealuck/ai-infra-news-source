import { randomUUID } from 'node:crypto';
import { paperSignature, parsePaperReading } from './paper-reading.js';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fetchPaper, readHtml } from '../collectors/arxiv.js';
import { arxivAuthorText, arxivWorkId, openAlexAuthorsPage, openAlexAuthorUrl, openAlexBylineName, openAlexSignedByline } from '../collectors/paper-author-sources.js';
import { publicationDoi, publisherOrcid, type PublicationAnchor } from '../collectors/publisher-author.js';
import { hash, readJson } from '../core/json.js';
import { root, transaction } from '../db/connection.js';
import { searchAssistantWeb } from './assistant-web-search.js';
import { findSetupSocial } from './setup-discovery.js';

type ReadSource = (url: string, signal?: AbortSignal) => Promise<string>;
type Identifier = { namespace: 'openalex-author' | 'orcid' | 'x' | 'website'; value: string; source: string };
type Enrichment = { identities: Identifier[]; organization?: string };
type Work = ReturnType<typeof openAlexAuthorsPage>['works'][number];
const normalName = (value: string) => arxivAuthorText(value).toLowerCase();
const arxivId = /^(\d{4}\.\d{4,5})(?:v[1-9]\d*)?$/;
const orcidId = (value?: string) => /^(?:https:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i.exec(value ?? '')?.[1].toUpperCase();
const openAlexId = (value?: string) => /^(?:https:\/\/openalex\.org\/)?(A[1-9]\d{0,18})$/i.exec(value ?? '')?.[1].toUpperCase();
const retryHours = [6, 24, 48];
const claimMs = 40_000;
const workMs = 25_000;
const curatedOrganizations = new Set((readJson(join(root, 'config', 'watch-proposals.json')) as
  { organization?: string; identities: [string, string][] }[]).flatMap(item =>
  item.organization?.trim() ? item.identities.map(([namespace, value]) => namespace + ':' + value.toLowerCase()) : []));

function hasSignedOrganization(db: DatabaseSync, paper: string, names: Set<string>) {
  const evidence = db.prepare(`SELECT r.evidence_json FROM paper_reading r JOIN event_revision e ON e.id = r.revision_id
    WHERE e.event_id = ? ORDER BY r.rowid DESC LIMIT 1`).get('arxiv:' + paper)?.evidence_json;
  if (!evidence) return false;
  const { byline } = paperSignature(parsePaperReading(String(evidence)));
  return Array.isArray(byline) && byline.some(author => typeof author?.name === 'string' && names.has(normalName(author.name))
    && Array.isArray(author.affiliations) && author.affiliations.some(value => typeof value === 'string' && value.trim()));
}

function watchInput(db: DatabaseSync, targetId: string) {
  const target = db.prepare(`SELECT t.name, t.tracking_enabled, s.arxiv_enabled, s.arxiv_name, s.arxiv_paper_id, s.organization, s.arxiv_aliases_json,
      EXISTS (SELECT 1 FROM watch_relation WHERE from_target_id = t.id AND kind = 'affiliation' AND valid_to IS NULL) AS has_affiliation
    FROM watch_target t LEFT JOIN watch_target_setting s ON s.target_id = t.id
    WHERE t.id = ? AND t.kind = 'person' AND COALESCE(s.removed, 0) = 0
      AND (t.tracking_enabled = 1 OR s.arxiv_enabled = 1)`).get(targetId);
  if (!target) return;
  const identities = db.prepare(`SELECT namespace, value, source_url FROM watch_identifier
    WHERE target_id = ? AND namespace IN ('arxiv-author', 'openalex-author', 'orcid', 'x', 'website') ORDER BY namespace, value`).all(targetId);
  const value = (namespace: string) => String(identities.find(identity => identity.namespace === namespace)?.value ?? '');
  const legacyByline = identities.find(identity => identity.namespace === 'arxiv-author');
  const legacyPaper = arxivWorkId({ locations: [{ landing_page_url: String(legacyByline?.source_url ?? '') }] });
  const paper = arxivId.exec(String(target.arxiv_paper_id ?? legacyPaper ?? ''))?.[1];
  const name = arxivAuthorText(String(target.arxiv_name ?? legacyByline?.value ?? target.name));
  const orcid = orcidId(value('orcid'));
  const alex = openAlexId(value('openalex-author'));
  const x = value('x');
  const website = value('website');
  const aliases = JSON.parse(String(target.arxiv_aliases_json ?? '[]')) as string[];
  const names = new Set([name, String(target.name), ...aliases].map(normalName));
  const hasCuratedOrganization = !targetId.startsWith('manual:') && identities.some(identity =>
    curatedOrganizations.has(String(identity.namespace) + ':' + String(identity.value).toLowerCase()));
  const needsOrganization = Boolean(paper && target.organization === null && !target.has_affiliation
    && !hasCuratedOrganization && !hasSignedOrganization(db, paper, names));
  const needsAcademic = Boolean(paper && (!alex || !orcid));
  const needsX = !x && Boolean(paper || orcid);
  const needsWebsite = !website && Boolean(paper || orcid || x);
  if (!name || (!needsOrganization && !needsAcademic && !needsX && !needsWebsite)) return;
  return { name, names, paper, orcid, alex, x, needsOrganization, needsAcademic, needsX, needsWebsite,
    mayEnableX: target.arxiv_enabled === 1 && target.tracking_enabled === 0 && !x,
    key: hash([target.name, name, paper, aliases, identities, paper && !orcid ? 'publisher-orcid' : undefined]) };
}

export function enqueueWatchEnrichment(db: DatabaseSync, targetId: string, options?: { mayEnableX?: boolean }) {
  const selected = watchInput(db, targetId);
  if (!selected) return;
  db.prepare(`INSERT INTO watch_author_enrichment (target_id, input_key, enable_x, due_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(target_id) DO UPDATE SET input_key = excluded.input_key, enable_x = 0, due_at = excluded.due_at,
      attempts = 0, claim_id = NULL, lease_until = 0
    WHERE watch_author_enrichment.input_key <> excluded.input_key`)
    .run(targetId, selected.key, Number(options?.mayEnableX === true && selected.mayEnableX), Date.now());
}

export function enqueueMissingWatchOrcids(db: DatabaseSync) {
  const targets = db.prepare(`SELECT t.id FROM watch_target t LEFT JOIN watch_target_setting s ON s.target_id = t.id
    WHERE t.kind = 'person' AND COALESCE(s.removed, 0) = 0 AND (t.tracking_enabled = 1 OR s.arxiv_enabled = 1)
      AND NOT EXISTS (SELECT 1 FROM watch_identifier i WHERE i.target_id = t.id AND i.namespace = 'orcid')`).all();
  transaction(db, () => {
    for (const target of targets) {
      const id = String(target.id);
      if (watchInput(db, id)?.paper) enqueueWatchEnrichment(db, id);
    }
  });
}

function officialPublication(db: DatabaseSync, paperId: string): PublicationAnchor | undefined {
  const local = db.prepare(`SELECT payload_json FROM source_record
    WHERE source = 'arxiv' AND external_id = ? AND json_valid(payload_json)
      AND json_type(payload_json, '$.authors') = 'array' ORDER BY rowid DESC LIMIT 1`).get(paperId);
  if (!local) return;
  const { title, authors, doi } = JSON.parse(String(local.payload_json)) as { title?: string; authors: unknown[]; doi?: string };
  if (title && authors.length && authors.every(name => typeof name === 'string' && name.trim())) {
    return { title, authors: authors as string[], doi };
  }
  return undefined;
}

function authorBinding(paper: string, names: string[], name: string, works: Work[]) {
  const expected = names.map(normalName);
  const matches = expected.flatMap((value, index) => value === normalName(name) ? [index] : []);
  if (matches.length !== 1) return;
  const bindings = works.flatMap(work => {
    const byline = openAlexSignedByline(paper, names, work);
    if (!byline || !work.id) return [];
    const signature = byline[matches[0]];
    const id = openAlexId(signature.author?.id);
    if (!id) return [];
    const orcids = new Set([orcidId(signature.raw_orcid), orcidId(signature.author?.orcid)].filter(Boolean));
    const affiliations = (signature.institutions ?? []).flatMap(institution => institution.display_name?.trim() || []);
    return [{ id, orcid: orcids.size === 1 ? [...orcids][0] : undefined, affiliations, source: work.id }];
  });
  if (new Set(bindings.map(binding => binding.id)).size !== 1) return;
  const orcids = new Set(bindings.map(binding => binding.orcid).filter(Boolean));
  return { ...bindings[0], orcid: orcids.size === 1 ? [...orcids][0] : undefined,
    affiliations: [...new Set(bindings.flatMap(binding => binding.affiliations))] };
}

async function enrichAuthor(input: NonNullable<ReturnType<typeof watchInput>>, localPaper: PublicationAnchor | undefined, read: ReadSource,
  web: typeof searchAssistantWeb, mirrors: string[], signal: AbortSignal): Promise<Enrichment> {
  const identities: Identifier[] = [];
  const requests = new Map<string, Promise<string>>();
  const readOnce = (url: string) => {
    const requested = requests.get(url);
    if (requested) return requested;
    const pending = read(url, signal);
    requests.set(url, pending);
    return pending;
  };
  let orcid = input.orcid;
  let x = input.x;
  let affiliations: string[] = [];
  if (input.paper && (input.needsAcademic || input.needsOrganization || input.needsX || input.needsWebsite && !orcid)) {
    try {
      const anchor = localPaper ?? (await fetchPaper(input.paper, undefined, readOnce)).payload;
      const readPublisher = (url: string) => read(url, AbortSignal.any([signal, AbortSignal.timeout(4500)]));
      const published = orcid ? undefined : await publisherOrcid(anchor, input.names, readPublisher).catch(() => undefined);
      const conflicting = Boolean(published && 'conflicting' in published);
      if (published && 'value' in published) {
        orcid = published.value;
        identities.push({ namespace: 'orcid', ...published });
      }
      const url = openAlexAuthorUrl('doi:https://doi.org/10.48550/arxiv.' + input.paper, 0, 5);
      const works = await readOnce(url).then(body => openAlexAuthorsPage(body).works).catch(() => []);
      const identified = authorBinding(input.paper, anchor.authors, input.name, works);
      const related = orcid || conflicting ? undefined : await relatedPublisherOrcid(anchor, input.names, input.alex ?? identified?.id,
        readOnce, readPublisher).catch(() => undefined);
      if (related?.signature) {
        orcid = related.signature.value;
        identities.push({ namespace: 'orcid', ...related.signature });
      }
      if (identified && (!input.alex || input.alex === identified.id) && (!orcid || !identified.orcid || orcid === identified.orcid)) {
        affiliations = identified.affiliations;
        if (!input.alex) identities.push({ namespace: 'openalex-author', value: identified.id, source: identified.source });
        if (!orcid && identified.orcid && !conflicting && !related?.conflicting) {
          orcid = identified.orcid;
          identities.push({ namespace: 'orcid', value: identified.orcid, source: identified.source });
        }
      }
    } catch { /* The author remains followed while the public record is unavailable. */ }
  }
  if (input.needsX && (orcid || affiliations.length) && !signal.aborted) {
    const social = await findSetupSocial({ name: input.name, orcid, affiliations }, readOnce,
      (query, request, limit) => web(query, request, limit ? AbortSignal.any([signal, limit]) : signal), mirrors).catch(() => undefined);
    if (social?.verified && /^[a-z\d_]{1,15}$/i.test(social.handle) && URL.parse(social.source)?.protocol === 'https:') {
      x = social.handle;
      identities.push({ namespace: 'x', value: x, source: social.source });
    }
  }
  if (input.needsWebsite && !signal.aborted) {
    const website = (orcid ? await orcidWebsite(orcid, readOnce) : undefined)
      ?? (x ? await profileWebsite(x, input.names, readOnce) : undefined);
    if (website) identities.push(website);
  }
  const organizations = input.needsOrganization ? affiliations.filter(name => name.length <= 180) : [];
  const organization = organizations.join(' · ');
  return { identities, organization: organization.length > 180 ? organizations[0] : organization || undefined };
}

async function relatedPublisherOrcid(anchor: PublicationAnchor, aliases: Set<string>, alex: string | undefined,
  read: (url: string) => Promise<string>, readPublisher: (url: string) => Promise<string>) {
  if (!alex) return;
  const names = new Set([...aliases].map(openAlexBylineName));
  const coauthors = new Set(anchor.authors.map(openAlexBylineName).filter(name => !names.has(name)));
  if (coauthors.size < 2) return;
  const works = openAlexAuthorsPage(await read(openAlexAuthorUrl('author.id:' + alex + ',has_doi:true', 0, 16))).works;
  const publications = works.flatMap(work => {
    const doi = publicationDoi(work.doi);
    if (!doi || doi === publicationDoi(anchor.doi) || !work.title || !work.authorships) return [];
    const authors = work.authorships.map(signature => signature.raw_author_name || signature.author?.display_name || '');
    const byline = authors.map(openAlexBylineName);
    const matches = byline.flatMap((name, index) => names.has(name) ? [index] : []);
    const shared = new Set(byline.filter(name => coauthors.has(name)));
    if (matches.length !== 1 || shared.size < 2 || openAlexId(work.authorships[matches[0]].author?.id) !== alex) return [];
    return [{ doi, title: work.title, authors }];
  });
  const unique = [...new Map(publications.map(work => [work.doi, work])).values()].slice(0, 3);
  const findings = await Promise.allSettled(unique.map(work => publisherOrcid(work, aliases, readPublisher)));
  const signatures = findings.flatMap(found => found.status === 'fulfilled' && found.value && 'value' in found.value ? [found.value] : []);
  const count = new Set(signatures.map(signature => signature.value)).size;
  return { signature: count === 1 ? signatures[0] : undefined, conflicting: count > 1 };
}

function homepage(value: unknown) {
  const url = typeof value === 'string' && value.length <= 500 ? URL.parse(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return;
  const host = url.hostname.replace(/^www\./i, '');
  if (!/^[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}$/i.test(host) || /\.(?:localhost|local|internal)$/i.test(host)
    || /(?:^|\.)(?:x\.com|twitter\.com|t\.co|orcid\.org|openalex\.org|linkedin\.com|scholar\.google\.com)$/i.test(host)) return;
  url.hash = '';
  return url.href;
}

async function orcidWebsite(orcid: string, read: (url: string) => Promise<string>) {
  try {
    const record = JSON.parse(await read('https://pub.orcid.org/v3.0/' + orcid + '/person')) as {
      'researcher-urls'?: { 'researcher-url'?: { 'url-name'?: string; url?: { value?: string } }[] };
    };
    const links = (record['researcher-urls']?.['researcher-url'] ?? []).flatMap(item => {
      const url = homepage(item.url?.value);
      return url ? [{ url, label: item['url-name']?.trim() ?? '' }] : [];
    });
    const named = [...new Set(links.filter(link => /^(?:personal\b.*|home(?:\s?page)?|个人主页)$/i.test(link.label)).map(link => link.url))];
    const website = named.length === 1 ? named[0] : !named.length && links.length === 1 && !links[0].label ? links[0].url : undefined;
    return website ? { namespace: 'website' as const, value: website, source: 'https://orcid.org/' + orcid } : undefined;
  } catch { return undefined; }
}

async function profileWebsite(handle: string, names: Set<string>, read: (url: string) => Promise<string>) {
  if (!/^[a-z\d_]{1,15}$/i.test(handle)) return;
  try {
    const record = JSON.parse(await read('https://api.fxtwitter.com/2/profile/' + handle)) as {
      code?: number; user?: { screen_name?: string; name?: string; display_name?: string; website?: { url?: string } };
    };
    const account = record.user;
    if (record.code !== 200 || account?.screen_name?.toLowerCase() !== handle.toLowerCase()
      || !names.has(normalName(account.name ?? account.display_name ?? ''))) return;
    const value = homepage(account.website?.url);
    return value ? { namespace: 'website' as const, value, source: 'https://x.com/' + handle } : undefined;
  } catch { return undefined; }
}

function claimJob(db: DatabaseSync) {
  const now = Date.now();
  const token = randomUUID();
  const row = db.prepare(`UPDATE watch_author_enrichment SET claim_id = ?, lease_until = ?
    WHERE target_id = (SELECT target_id FROM watch_author_enrichment
      WHERE due_at <= ? AND lease_until <= ? ORDER BY due_at, target_id LIMIT 1)
    RETURNING target_id, input_key, attempts`).get(token, now + claimMs, now, now);
  return row && { targetId: String(row.target_id), key: String(row.input_key), attempts: Number(row.attempts), token };
}

function finishJob(db: DatabaseSync, job: NonNullable<ReturnType<typeof claimJob>>, enrichment: Enrichment = { identities: [] }) {
  transaction(db, () => {
    const lease = db.prepare('SELECT enable_x FROM watch_author_enrichment WHERE target_id = ? AND claim_id = ?').get(job.targetId, job.token);
    if (!lease) return;
    const input = watchInput(db, job.targetId);
    const conflict = db.prepare('SELECT target_id FROM watch_identifier WHERE namespace = ? AND lower(value) = lower(?)');
    const duplicate = enrichment.identities.some(identity => {
      if (identity.namespace === 'website') return false;
      const owner = conflict.get(identity.namespace, identity.value);
      return owner && owner.target_id !== job.targetId;
    });
    const unchanged = input?.key === job.key && !duplicate;
    if (unchanged) {
      const owned = db.prepare('SELECT 1 FROM watch_identifier WHERE target_id = ? AND namespace = ?');
      const insert = db.prepare('INSERT INTO watch_identifier (namespace, value, target_id, source_url) VALUES (?, ?, ?, ?)');
      for (const identity of enrichment.identities) {
        if (owned.get(job.targetId, identity.namespace) || conflict.get(identity.namespace, identity.value)) continue;
        insert.run(identity.namespace, identity.value, job.targetId, identity.source);
        if (identity.namespace === 'x' && lease.enable_x === 1 && input.mayEnableX) {
          db.prepare('UPDATE watch_target SET tracking_enabled = 1 WHERE id = ?').run(job.targetId);
        }
      }
      if (enrichment.organization && input.needsOrganization) {
        db.prepare(`INSERT INTO watch_target_setting (target_id, organization) VALUES (?, ?)
          ON CONFLICT(target_id) DO UPDATE SET organization = excluded.organization WHERE organization IS NULL`)
          .run(job.targetId, enrichment.organization);
      }
    }
    const current = unchanged && watchInput(db, job.targetId);
    const delay = retryHours[job.attempts] ?? (current && current.paper && !current.orcid ? 30 * 24 : undefined);
    // Organization writes trigger the same setting hook as user edits. Preserve a still-valid prior intent after our own write.
    const enableX = Number(Boolean(current && current.mayEnableX && lease.enable_x === 1));
    db.prepare(`UPDATE watch_author_enrichment SET input_key = ?, due_at = ?, attempts = attempts + 1, enable_x = ?,
      claim_id = NULL, lease_until = 0 WHERE target_id = ? AND claim_id = ?`)
      .run(current ? current.key : job.key, current && delay ? Date.now() + delay * 3_600_000 : null, enableX, job.targetId, job.token);
  });
}

export function createWatchEnrichment(db: DatabaseSync, options: { read?: ReadSource; web?: typeof searchAssistantWeb; mirrors?: string[] } = {}) {
  const read = options.read ?? readHtml;
  const web = options.web ?? searchAssistantWeb;
  const mirrors = options.mirrors ?? (readJson(join(root, 'config', 'queries.json')) as { daily: { mirrors: string[] } }).daily.mirrors.slice(0, 2);
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  async function drain() {
    while (!stop.signal.aborted) {
      const job = claimJob(db);
      if (!job) return;
      const input = watchInput(db, job.targetId);
      if (!input || input.key !== job.key) { finishJob(db, job); continue; }
      const anchor = input.paper ? officialPublication(db, input.paper) : undefined;
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(workMs)]);
      const enrichment = await enrichAuthor(input, anchor, read, web, mirrors, signal);
      if (!stop.signal.aborted) finishJob(db, job, enrichment);
    }
  }

  function wake() {
    if (stop.signal.aborted || running) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    const next = db.prepare('SELECT min(max(due_at, lease_until)) AS time FROM watch_author_enrichment WHERE due_at IS NOT NULL').get();
    if (typeof next?.time !== 'number') return;
    timer = setTimeout(() => {
      timer = undefined;
      running = true;
      void drain().catch(error => console.error('Author enrichment:', error)).finally(() => {
        running = false;
        wake();
      });
    }, Math.min(2_147_483_647, Math.max(0, next.time - Date.now())));
    timer.unref();
  }

  return { wake, close() { stop.abort(); if (timer) clearTimeout(timer); } };
}
