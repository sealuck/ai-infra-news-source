import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Collection, SourceRecord } from '../app/publication.js';
import { hash, writeJsonFile } from '../core/json.js';
import { root } from '../db/connection.js';
import { parsePaper, SourceHttpError } from './arxiv.js';
import { arxivApiQuery, arxivAtomPage, arxivVersionRecord } from './arxiv-atom.js';

export type Origin = { channel: 'authors' | 'topics' | 'links'; scope: string; url: string; evidence?: 'byline' | 'openalex-author';
  authorId?: string; anchorPaper?: string };
export type Announcement = { announced: string; type: string; url: string };
export type PaperLookup = { id: string; origins: Origin[]; announcement?: Announcement };
export type FailedLookup = { paper: PaperLookup; urls: string[]; invalidResponse: boolean };

export function batches<T>(items: T[], size: number) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}

// Initial collection and retries rebuild requests from IDs, never from stored URLs.
export async function verifyPaperVersions(papers: PaperLookup[], verified: Map<string, SourceRecord>,
  metadataRequest: (url: string) => Promise<string>, cacheMetadata: boolean, coverage: Collection['coverage']) {
  const failed = new Map<string, Omit<FailedLookup, 'paper'>>();
  function failure(id: string, url: string, error: unknown, previous?: string) {
    failed.set(id, { urls: previous ? [previous, url] : [url], invalidResponse: error instanceof assert.AssertionError });
    const prefix = previous ? 'Batch response omitted usable version metadata; abstract page: ' : '';
    coverage.push({ source: 'paper-metadata', scope: id, status: 'failed', cursor: url, error: prefix + String(error) });
  }
  async function retryMetadata<T>(request: () => Promise<T>): Promise<T> {
    try { return await request(); }
    catch (error) {
      const transient = error instanceof SourceHttpError ? error.status === 408 || error.status >= 500
        : error instanceof Error && ['TimeoutError', 'AbortError', 'TypeError'].includes(error.name);
      if (!transient || (error instanceof SourceHttpError && error.retryAfterMs)) throw error;
      return request();
    }
  }
  const cacheFile = (url: string) => join(root, 'var', 'paper-metadata-cache', hash(url) + '.json');
  async function cachedMetadata(url: string, pinned: boolean): Promise<string | undefined> {
    if (!cacheMetadata || !pinned) return undefined;
    try {
      const saved = JSON.parse(await readFile(cacheFile(url), 'utf8')) as { url: string; at: number; body: string };
      if (saved.url === url) return saved.body;
    } catch { /* Cache miss. */ }
    return undefined;
  }
  function saveMetadata(url: string, body: string) {
    if (cacheMetadata) {
      try { writeJsonFile(cacheFile(url), { url, at: Date.now(), body }); }
      catch { /* An unavailable cache must not stop paper collection. */ }
    }
  }

  const batchUrl = (ids: string[]) => arxivApiQuery({ id_list: [...ids].sort().join(','), max_results: String(ids.length) });
  async function fetchBatch(url: string, ids: string[]) {
    const pinned = ids.every(id => /v\d+$/.test(id));
    const cached = await cachedMetadata(url, pinned);
    const body = cached ?? await retryMetadata(() => metadataRequest(url));
    const returned = arxivAtomPage(body).papers.map(arxivVersionRecord).filter(paper => paper !== undefined);
    for (const id of ids) {
      const matches = returned.filter(paper => id === paper.externalId + paper.revisionKey || id === paper.externalId);
      if (matches.length === 1) verified.set(id, matches[0]);
    }
    if (pinned && !cached && ids.every(id => verified.has(id))) saveMetadata(url, body);
  }

  const missing = new Map<string, string>();
  for (const batch of batches(papers.filter(item => !verified.has(item.id)), 20)) {
    const ids = batch.map(item => item.id);
    const url = batchUrl(ids);
    try {
      await fetchBatch(url, ids);
      const unresolved = ids.filter(id => !verified.has(id));
      // Keep valid entries and retry only the missing IDs before using the HTML fallback.
      const retryUrl = unresolved.length ? batchUrl(unresolved) : url;
      if (unresolved.length && unresolved.length < ids.length) {
        try { await fetchBatch(retryUrl, unresolved); }
        catch { /* The exact-version abstract page can still resolve missing entries. */ }
      }
      for (const id of unresolved) if (!verified.has(id)) missing.set(id, retryUrl);
    } catch (error) {
      for (const id of ids) failure(id, url, error);
    }
  }
  for (const [id, previous] of missing) {
    const url = 'https://arxiv.org/abs/' + id;
    try {
      const cached = await cachedMetadata(url, /v\d+$/.test(id));
      const body = cached ?? await retryMetadata(() => metadataRequest(url));
      const paper = parsePaper(body, id);
      assert(paper.submitted?.precision === 'instant', 'Missing precise submission timestamp');
      if (!cached && /v\d+$/.test(id)) saveMetadata(url, body);
      verified.set(id, paper);
    } catch (error) {
      failure(id, url, error, previous);
    }
  }

  return papers.flatMap(paper => {
    const error = failed.get(paper.id);
    return error && !verified.has(paper.id) ? [{ paper, ...error }] : [];
  });
}
