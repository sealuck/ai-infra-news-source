import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { plainText, fetchPaper, readHtml } from '../collectors/arxiv.js';
import { arxivAuthorText } from '../collectors/paper-author-sources.js';
import { paperCareer } from '../collectors/paper-career.js';
import { hash, parseJson } from '../core/json.js';
import { paperMetadata } from '../core/paper.js';
import { issueWindow } from '../core/time.js';
import { transaction } from '../db/connection.js';
import { mergeVerifiedPaperCredits, verifiedPaperCredits, type PaperAuthorEvidence, type SignedPaperAuthor } from './paper-credits.js';

type Byline = SignedPaperAuthor & { affiliations: string[] };
type PaperHtml = { byline: Byline[]; sections: { title: string; anchor: string }[]; affiliations?: string[] };
interface PaperReading {
  metadata?: { title: string; abstract: string; authors: string[]; firstDate?: string };
  html?: PaperHtml | null;
  authorEvidence?: PaperAuthorEvidence | null;
  authorEvidencePending?: boolean;
}

export function paperLinks(eventId: string, version: string) {
  const id = /^arxiv:(\d{4}\.\d{4,5})$/.exec(eventId)?.[1];
  if (!id || !/^v[1-9]\d*$/.test(version)) return null;
  const key = id + version;
  return { key, abstract: 'https://arxiv.org/abs/' + key, html: 'https://arxiv.org/html/' + key };
}

export function readPaperReading(db: DatabaseSync, revisionId: string) {
  const row = db.prepare('SELECT evidence_json, last_error FROM paper_reading WHERE revision_id = ?').get(revisionId);
  if (!row) return null;
  const evidence = parseJson(String(row.evidence_json)) as PaperReading;
  if (evidence.html) evidence.html = reconcilePaperByline(evidence.html, evidence.metadata?.authors ?? []);
  return { evidence, delayed: row.last_error !== null };
}

export function readPaperMetadata(db: DatabaseSync, eventId: string, revisionId: string) {
  const stored = readPaperReading(db, revisionId)?.evidence.metadata;
  return stored?.abstract ? stored : paperMetadata(db, eventId, revisionId) ?? stored;
}

export function readAbstractTranslation(db: DatabaseSync, revisionId: string, original: string) {
  const row = db.prepare('SELECT translation FROM paper_abstract_translation WHERE revision_id = ? AND original_hash = ?')
    .get(revisionId, hash(original));
  return typeof row?.translation === 'string' ? row.translation : '';
}

export function saveAbstractTranslation(db: DatabaseSync, eventId: string, version: string, value: string) {
  assert(paperLinks(eventId, version), 'Expected a versioned arXiv paper');
  return transaction(db, () => {
    const row = db.prepare('SELECT id FROM event_revision WHERE event_id = ? AND revision_key = ?').get(eventId, version);
    assert(typeof row?.id === 'string', 'Paper revision does not exist');
    writeAbstractTranslation(db, eventId, row.id, value);
    return { eventId, version };
  });
}

export function writeAbstractTranslation(db: DatabaseSync, eventId: string, revisionId: string, value: string, originalHash?: string) {
  const translation = value.trim();
  assert(translation && translation.length <= 24000, 'Expected a nonempty abstract translation');
  const metadata = readPaperMetadata(db, eventId, revisionId);
  assert(metadata?.abstract, 'Original abstract is not available');
  const currentHash = hash(metadata.abstract);
  assert(originalHash === undefined || originalHash === currentHash, '原文摘要已改变，请按当前版本重新核对译文');
  db.prepare('INSERT INTO paper_abstract_translation VALUES (?, ?, ?) ON CONFLICT(revision_id) DO UPDATE SET original_hash = excluded.original_hash, translation = excluded.translation')
    .run(revisionId, currentHash, translation);
}

function latexElements(html: string, className: string) {
  const open: { tag: string; start: number; contentStart: number; matches: boolean }[] = [];
  const elements: { start: number; end: number; content: string }[] = [];
  for (const match of html.matchAll(/<(\/?)(span|div)\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi)) {
    const [markup, closing, name] = match;
    const tag = name.toLowerCase();
    const start = match.index;
    if (!closing) {
      const classes = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(markup);
      const matches = (classes?.[1] ?? classes?.[2] ?? '').split(/\s+/).includes(className);
      open.push({ tag, start, contentStart: start + markup.length, matches });
      continue;
    }
    const index = open.findLastIndex(element => element.tag === tag);
    if (index < 0) continue;
    const element = open[index];
    open.length = index;
    if (element.matches) elements.push({ start: element.start, end: start + markup.length, content: html.slice(element.contentStart, start) });
  }
  return elements.sort((a, b) => a.start - b.start);
}

function bylineText(markup: string) {
  const text = markup.split(/<(?:span|div|a)\b[^>]*(?:\bclass\s*=\s*["'][^"']*\bltx_(?:note|note_mark|role_email)\b|\bhref\s*=\s*["']mailto:)/i, 1)[0];
  return plainText(text.replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, ''))
    .split(/\bEmail\s*:|\{[^{}]+\}@[\p{L}\d.-]+\.[\p{L}]{2,}|(?:^|\s|[,(;])[^\s@<>]+@[\p{L}\d.-]+\.[\p{L}]{2,}|\s+(?:(?:co-)?corresponding authors?|(?:authors? )?contributed equally|equal contribution)\b/iu, 1)[0]
    .trim();
}

const authorNameKey = (value: string) => arxivAuthorText(value).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

function bylineEmailHashes(markups: string[]) {
  const addresses = new Set<string>();
  for (const markup of markups) {
    const text = plainText(markup).replace(/\{([^{}]+)\}@([\w.-]+\.[a-z]{2,})/gi, (_full, users: string, domain: string) =>
      users.split(',').map(user => user.trim() + '@' + domain).join(' '));
    const links = [...markup.matchAll(/\bhref=["']mailto:([^"'?\s]+)["']/gi)].map(match => match[1]);
    for (const address of [...links, ...(text.match(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi) ?? [])]) {
      addresses.add(address.toLowerCase());
    }
  }
  return [...addresses].map(address => hash(address));
}

function numberedSuperscripts(markup: string) {
  return [...markup.matchAll(/<sup\b[^>]*>\s*(\d+(?:\s*,\s*\d+)*)\s*<\/sup>/gi)].map(match => ({
    numbers: match[1].split(',').map(number => number.trim()), start: match.index, end: match.index + match[0].length,
  }));
}

function groupedByline(person: string, contacts: { content: string }[], authors: readonly string[], emailHashes: string[]): Byline[] {
  const markers = numberedSuperscripts(person);
  if (markers.length < 2 || bylineText(person.slice(markers.at(-1)!.end))) return [];
  const affiliations = new Map<string, string>();
  for (const { content } of contacts) {
    const groups = numberedSuperscripts(content);
    groups.forEach((group, index) => {
      const affiliation = bylineText(content.slice(group.end, groups[index + 1]?.start));
      if (/\p{L}/u.test(affiliation)) for (const number of group.numbers) affiliations.set(number, affiliation);
    });
  }
  const names = new Set(authors.map(authorNameKey));
  const byline = markers.map((marker, index) => ({
    name: bylineText(person.slice(markers[index - 1]?.end ?? 0, marker.start)).replace(/^[\s,;]+(?:and\s+)?/i, ''),
    affiliations: marker.numbers.map(number => affiliations.get(number) ?? '').filter(Boolean),
    ...(emailHashes.length ? { groupEmailHashes: emailHashes } : {}),
  }));
  return byline.every(author => author.affiliations.length && author.name && (!names.size || names.has(authorNameKey(author.name))))
    && new Set(byline.map(author => authorNameKey(author.name))).size === byline.length ? byline : [];
}

export function reconcilePaperByline(html: PaperHtml, authors: readonly string[]): PaperHtml {
  const names = [...new Set([...authors, ...html.byline.map(author => author.name)].map(authorNameKey).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  const isAuthorList = (value: string) => {
    let remaining = authorNameKey(value);
    if (!remaining) return false;
    while (remaining) {
      const name = names.find(name => remaining === name || remaining.startsWith(name + ' '));
      if (!name) return false;
      remaining = remaining.slice(name.length).trimStart();
    }
    return true;
  };
  const affiliations = new Set(html.affiliations);
  const byline = html.byline.filter(author => {
    const institutions = author.affiliations.filter(name => !isAuthorList(name));
    if (institutions.length === author.affiliations.length) return true;
    // A misparsed author group cannot establish which author owns the remaining affiliation.
    for (const institution of institutions) affiliations.add(institution);
    return false;
  });
  if (byline.length === html.byline.length) return html;
  return { ...html, byline, ...(affiliations.size ? { affiliations: [...affiliations] } : {}) };
}

export function parsePaperHtml(html: string, authors: readonly string[] = []): PaperHtml {
  const article = html.match(/<article\b[^>]*class=["'][^"']*\bltx_document\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (!article) throw new Error('arXiv HTML does not contain a LaTeXML article');
  const header = article.split(/<(?:section|div)\b[^>]*class=["'][^"']*\bltx_(?:abstract|section)\b/)[0];
  const byline = latexElements(header, 'ltx_creator').flatMap(({ content: creator }) => {
    const person = latexElements(creator, 'ltx_personname')[0]?.content ?? '';
    const name = bylineText(person);
    const contacts = latexElements(creator, 'ltx_role_affiliation');
    const institutions = latexElements(creator, 'ltx_affiliation_institution')
      .filter(institution => !contacts.some(contact => institution.start >= contact.start && institution.end <= contact.end));
    const affiliations = [...contacts, ...institutions].sort((a, b) => a.start - b.start)
      .map(({ content }) => bylineText(content).replace(/^Affiliation:\s*/i, '').replace(/\s+([,;])/g, '$1').replace(/[,;]+$/, '').trim())
      .filter(value => /\p{L}/u.test(value) && !value.includes('@'));
    const emailHashes = bylineEmailHashes([
      ...latexElements(creator, 'ltx_role_email').map(({ content }) => content),
      ...contacts.flatMap(({ content }) => /\bEmail\s*:/i.test(content) ? [content.split(/\bEmail\s*:/i).slice(1).join(' ')] : []),
    ]);
    const group = groupedByline(person, contacts, authors, emailHashes);
    if (group.length) return group;
    const orcids = new Set([...creator.matchAll(/\bhref=["']https?:\/\/orcid\.org\/(\d{4}-\d{4}-\d{4}-[\dX]{4})\/?["']/gi)]
      .map(match => match[1].toUpperCase()));
    const signature: SignedPaperAuthor = { name,
      ...(emailHashes.length === 1 ? { emailHash: emailHashes[0] } : {}),
      ...(orcids.size === 1 ? { orcid: [...orcids][0] } : {}) };
    return name && (affiliations.length || signature.emailHash || signature.orcid)
      ? [{ ...signature, affiliations: [...new Set(affiliations)] }] : [];
  });
  const sections = [...article.matchAll(/<section\b([^>]*\bclass=["'][^"']*\bltx_section\b[^"']*["'][^>]*)>\s*<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/g)]
    .flatMap(([, attributes, heading]) => {
      const anchor = attributes.match(/\bid=["']([\w.:-]+)["']/)?.[1];
      const title = plainText(heading);
      return anchor && title ? [{ title, anchor }] : [];
    });
  return reconcilePaperByline({ byline, sections }, authors);
}

function takeJobs(db: DatabaseSync, issue?: string) {
  const now = new Date();
  const claimedUntil = new Date(now.getTime() + 120_000).toISOString();
  const cutoff = issue ? issueWindow(issue).until : null;
  return transaction(db, () => {
    const ready = db.prepare(`
      SELECT r.id, r.event_id, r.revision_key, p.evidence_json,
        json_type(r.summary_json, '$.authorEvidence.notes[0]') = 'object' AS credits_ready
      FROM event_revision r JOIN event e ON e.id = r.event_id
      JOIN review_item i ON i.revision_id = r.id
      LEFT JOIN paper_reading p ON p.revision_id = r.id
      WHERE e.kind = 'paper' AND i.state <> 'deleted'
        AND ($cutoff IS NULL OR EXISTS (SELECT 1 FROM daily_report_item item JOIN daily_report report ON report.id = item.report_id
          WHERE item.revision_id = r.id AND report.time_zone = 'Asia/Shanghai' AND report.cutoff_utc = $cutoff))
        AND r.event_id GLOB 'arxiv:[0-9][0-9][0-9][0-9].[0-9][0-9][0-9][0-9]*'
        AND (p.revision_id IS NULL OR p.retry_after_utc <= $now
          OR (p.retry_after_utc IS NULL AND json_type(p.evidence_json, '$.authorEvidence') IS NULL
            AND json_type(r.summary_json, '$.authorEvidence.notes[0]') IS NULL))
      ORDER BY r.rowid DESC
    `).all({ $now: now.toISOString(), $cutoff: cutoff }).flatMap(row => {
      const eventId = String(row.event_id);
      const links = paperLinks(eventId, String(row.revision_key));
      return links ? [{ revisionId: String(row.id), eventId, links, claimedUntil, creditsReady: Boolean(row.credits_ready),
        cached: row.evidence_json ? parseJson(String(row.evidence_json)) as PaperReading : {} }] : [];
    }).slice(0, 3);
    const claim = db.prepare(`
      INSERT INTO paper_reading (revision_id, evidence_json, retry_after_utc) VALUES (?, '{}', ?)
      ON CONFLICT(revision_id) DO UPDATE SET retry_after_utc = excluded.retry_after_utc
    `);
    for (const job of ready) claim.run(job.revisionId, claimedUntil);
    return ready;
  });
}

async function enrichPaper(db: DatabaseSync, { revisionId, eventId, links, cached, claimedUntil, creditsReady }: ReturnType<typeof takeJobs>[number]) {
  const stored = paperMetadata(db, eventId, revisionId);
  const metadata = async () => {
    if (cached.metadata) return cached.metadata;
    if (stored?.abstract) return { title: stored.title, abstract: stored.abstract, authors: stored.authors, firstDate: stored.date ?? undefined };
    const paper = (await fetchPaper(links.key)).payload;
    return { title: paper.title, abstract: paper.abstract, authors: paper.authors,
      firstDate: paper.history.find(item => item.version === 'v1')?.submittedAt.slice(0, 10) };
  };
  const fullText = async () => {
    if (cached.html !== undefined) return cached.html;
    try {
      return parsePaperHtml(await readHtml(links.html));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('HTTP 404 ')) return null;
      throw error;
    }
  };
  const [meta, html] = await Promise.allSettled([metadata(), fullText()]);
  if (meta.status === 'fulfilled') cached.metadata = meta.value;
  if (html.status === 'fulfilled') {
    cached.html = html.value && reconcilePaperByline(html.value, cached.metadata?.authors ?? stored?.authors ?? []);
  }
  const errors = [meta, html].flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []);
  const hour = 60 * 60_000;
  let retryCreditsAfter = 0;
  if (!creditsReady && (cached.authorEvidence === undefined || cached.authorEvidencePending) && cached.metadata) {
    const { title, authors } = cached.metadata;
    const firstDate = stored?.date ?? cached.metadata.firstDate;
    if (firstDate && authors.length) {
      const career = await paperCareer({ id: eventId.slice(6), doi: stored?.doi ?? undefined, title, authors, firstDate },
        AbortSignal.timeout(15_000), fetch, { representative: true });
      const paperAge = Date.now() - Date.parse(firstDate);
      if (career.retry) retryCreditsAfter = hour;
      if (career.awaitingIndex && paperAge < 30 * 24 * hour) retryCreditsAfter = 24 * hour;
      if (!retryCreditsAfter || career.identities?.length) {
        cached.authorEvidence = mergeVerifiedPaperCredits(cached.authorEvidence, verifiedPaperCredits(db, firstDate, career));
      }
      cached.authorEvidencePending = retryCreditsAfter ? true : undefined;
    } else {
      cached.authorEvidence = null;
      cached.authorEvidencePending = undefined;
    }
  }
  const retryAfter = errors.length ? hour : retryCreditsAfter;
  const retry = retryAfter ? new Date(Date.now() + retryAfter).toISOString() : null;
  const update = db.prepare('UPDATE paper_reading SET evidence_json = ?, retry_after_utc = ?, last_error = ? WHERE revision_id = ? AND retry_after_utc = ?');
  update.run(JSON.stringify(cached), retry, errors.join('\n') || null, revisionId, claimedUntil);
  return { eventId, revisionId, available: Boolean(cached.metadata || cached.html), retry: Boolean(retry) };
}

export async function enrichPaperReadings(db: DatabaseSync, shouldContinue = () => true, maxBatches = Infinity, issue?: string) {
  const results = [];
  for (let batch = 0; batch < maxBatches && shouldContinue(); batch++) {
    const jobs = takeJobs(db, issue);
    if (!jobs.length) break;
    results.push(...await Promise.all(jobs.map(job => enrichPaper(db, job))));
  }
  return results;
}

export function startPaperReadingWorker(db: DatabaseSync) {
  let stopped = false;
  let pending: Promise<void> | undefined;
  const refresh = async () => {
    await enrichPaperReadings(db, () => !stopped, 1);
  };
  const wake = () => {
    if (pending) return;
    pending = refresh();
    void pending.catch(error => console.error('Paper reading:', error)).finally(() => { pending = undefined; });
  };
  const timer = setInterval(wake, 30_000).unref();
  wake();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending?.catch(() => {});
  };
}
