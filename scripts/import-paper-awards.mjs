import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { arxivKey, doiKey, textKey, titleKey, verify } from './paper-award-matching.mjs';
import { fetchAwards, reconcileAwards, venues } from './annual-paper-awards.mjs';
import { awardKey, matchesAwardByline } from './award-coverage.mjs';

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  'metadata-only': { type: 'boolean' }, 'identifiers-only': { type: 'boolean' }, 'recheck-partial': { type: 'boolean' },
  sync: { type: 'boolean' }, 'append-only': { type: 'boolean' }, year: { type: 'string' }, venue: { type: 'string' },
  'dry-run': { type: 'boolean' }, list: { type: 'boolean' },
} });
const syncing = values.sync;
const append = values['append-only'];
assert(!append || positionals.length, 'Append-only requires an input file');
assert(!syncing || !positionals.length, 'Do not mix automatic discovery and manual imports');
assert(values.sync || !(values.year || values.venue), 'Use --sync with --year or --venue');
assert(!values.venue || venues.includes(values.venue), 'Supported venues: ' + venues.join(', '));
const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const year = Number(values.year ?? today.slice(0, 4));
assert(Number.isInteger(year) && year >= 2000 && year <= 2100, 'Invalid award year');
const target = new URL('../config/paper-awards.json', import.meta.url);
const read = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const publicHttps = value => {
  const parsed = typeof value === 'string' ? URL.parse(value) : null;
  return Boolean(parsed?.protocol === 'https:' && !parsed.username && !parsed.password && parsed.hostname.includes('.'));
};
function recordFrom(row) {
  assert(typeof row?.venue === 'string' && row.venue.trim() && Number.isInteger(row.year) && row.year >= 1900 && row.year <= 2100,
    'Award requires venue and year');
  assert(typeof row.award === 'string' && row.award.trim() && typeof row.title === 'string' && row.title.trim(), 'Award requires name and paper title');
  assert(publicHttps(row.sourceUrl), 'Award requires the official HTTPS announcement');
  const { venue, year, award, title, sourceUrl } = row;
  const record = { venue: venue.trim(), year, award: award.trim(), title: title.trim().replace(/\s+/g, ' '), sourceUrl };
  if (typeof row.paperTitle === 'string' && row.paperTitle.trim()) record.paperTitle = row.paperTitle.trim().replace(/\s+/g, ' ');
  if (Number.isInteger(row.paperYear) && row.paperYear >= 1900 && row.paperYear <= year + 1) record.paperYear = row.paperYear;
  const doi = doiKey(row.doi);
  if (/^10\.\d{4,9}\/[\S]+$/.test(doi)) record.doi = doi;
  const arxiv = arxivKey(row.arxivId);
  if (arxiv) record.arxivId = arxiv;
  if (publicHttps(row.paperUrl)) record.paperUrl = row.paperUrl;
  if (/^\d{4}-\d{2}-\d{2}$/.test(row.announcedOn ?? '') && row.announcedOn.startsWith(`${year}-`)) record.announcedOn = row.announcedOn;
  const authors = Array.isArray(row.authors) ? row.authors.filter(name => typeof name === 'string' && name.trim()).map(name => name.trim()) : [];
  if (authors.length) record.authors = authors;
  if (row.authorAliases) {
    // Only manually reviewed aliases, keyed by the name in the announcement.
    assert((record.arxivId || record.doi) && Object.entries(row.authorAliases).every(([name, alias]) =>
      authors.includes(name) && typeof alias === 'string' && alias.trim()), 'Invalid author alias or missing paper identifier');
    record.authorAliases = row.authorAliases;
  }
  return record;
}

const recordKey = record => [
  textKey(record.venue),
  record.year,
  awardKey(record.award),
  textKey(record.title),
].join('/');
const openAlexKey = process.env.OPENALEX_API_KEY?.trim();
const select = 'id,doi,title,publication_year,locations,authorships';
async function openAlex(path) {
  const url = new URL(path, 'https://api.openalex.org');
  url.searchParams.set('select', select);
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${openAlexKey}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (response.status === 404) return null;
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await response.body?.cancel();
      await wait(1200 * (attempt + 1));
      continue;
    }
    if (!response.ok) throw Object.assign(new Error(`OpenAlex HTTP ${response.status}`), { status: response.status });
    return response.json();
  }
}

function isIncomplete(record) {
  return !record.workIndex || (record.authors?.length ?? 0) > (record.matchedAuthors?.length ?? 0);
}

function keepVerifiedMatch(record, match) {
  if (!match) return;
  if (!record.workIndex) { Object.assign(record, match); return; }
  if (record.workIndex !== match.workIndex) return;
  const previous = record.matchedAuthors ?? [];
  // An index refresh may omit IDs that were independently confirmed. Keep their evidence.
  const additions = match.matchedAuthors.filter(author => !previous.some(old =>
    old.id === author.id || textKey(old.name) === textKey(author.name)));
  if (additions.length) record.matchedAuthors = [...previous, ...additions];
}

const memo = new Map();
function lookup(path) {
  if (!memo.has(path)) memo.set(path, openAlex(path));
  return memo.get(path);
}
const paperDois = record => [...new Set([record.doi, record.arxivId && `10.48550/arxiv.${record.arxivId}`].filter(Boolean))];

async function resolveIdentifierBatches(pending) {
  const recordsByDoi = new Map();
  for (const record of pending) for (const doi of paperDois(record)) {
    const records = recordsByDoi.get(doi) ?? [];
    records.push(record);
    recordsByDoi.set(doi, records);
  }
  const dois = [...recordsByDoi.keys()];
  const batchSize = 45;
  let errors = 0;
  for (let i = 0; i < dois.length; i += batchSize) {
    const batch = dois.slice(i, i + batchSize);
    const query = new URLSearchParams({ filter: 'doi:' + batch.join('|'), per_page: String(batchSize) });
    let results;
    try { results = (await lookup(`/works?${query}`))?.results ?? []; }
    catch (error) { errors++; console.error(`OpenAlex DOI batch: ${error.message}`); continue; }
    for (const work of results) for (const record of recordsByDoi.get(doiKey(work.doi)) ?? []) {
      if (isIncomplete(record)) keepVerifiedMatch(record, verify(record, work));
    }
  }
  return errors;
}

function uniqueMatch(record, works) {
  const candidates = new Map(works.flatMap(work => {
    const match = verify(record, work);
    return match ? [[match.workIndex, match]] : [];
  }));
  if (candidates.size === 1) return [...candidates.values()][0];
}

async function resolveIdentifier(record) {
  const indexes = [...paperDois(record).map(id => `https://doi.org/${id}`)];
  if (record.workIndex) indexes.push(record.workIndex.slice('https://openalex.org/'.length));
  for (const index of indexes) {
    const match = verify(record, await lookup(`/works/${index}`));
    keepVerifiedMatch(record, match);
    if (!isIncomplete(record)) return;
  }
}

async function resolveTitleGroup(records) {
  const titlePhrases = [...new Set(records.flatMap(record => [record.title, record.paperTitle].filter(Boolean))
    .map(title => `"${title.replace(/["*?|\\]/g, ' ').trim()}"`))];
  const query = new URLSearchParams({ filter: `title.search.exact:${titlePhrases.join(' OR ')}`, per_page: '100' });
  let page;
  try { page = await lookup(`/works?${query}`); }
  catch (error) {
    if (error.status !== 400 || records.length === 1) throw error;
  }
  const works = page?.results ?? [];
  if (!page || page.meta?.count > works.length) {
    if (records.length === 1) return;
    const halfway = Math.ceil(records.length / 2);
    await resolveTitleGroup(records.slice(0, halfway));
    await resolveTitleGroup(records.slice(halfway));
    return;
  }
  const byTitle = Map.groupBy(works, work => titleKey(work.title ?? ''));
  for (const record of records) {
    const titles = [...new Set([record.title, record.paperTitle].filter(Boolean).map(titleKey))];
    keepVerifiedMatch(record, uniqueMatch(record, titles.flatMap(title => byTitle.get(title) ?? [])));
  }
}

async function resolveTitleBatches(pending) {
  const candidates = pending.filter(record => !record.workIndex && (record.authors?.length || record.paperUrl || paperDois(record).length));
  const batchSize = 8;
  let errors = 0;
  for (let start = 0; start < candidates.length; start += batchSize * 3) {
    await Promise.all(Array.from({ length: 3 }, async (_, index) => {
      const offset = start + index * batchSize;
      const batch = candidates.slice(offset, offset + batchSize);
      if (!batch.length) return;
      try { await resolveTitleGroup(batch); }
      catch (error) { errors++; console.error(`OpenAlex title batch: ${error.message}`); }
    }));
  }
  return errors;
}

const saved = await read(target);
if (values.list) {
  assert(!syncing && !positionals.length, 'List is read-only');
  const inventory = [...Map.groupBy(saved, r => r.venue)].map(([venue, records]) => {
    records.sort((a,b) => b.year - a.year);
    return { venue, latestYear: records[0].year, total: records.length,
      recent: records.filter(r => r.year >= year - 1).map(r => ({
        year: r.year, award: r.award, title: r.title, incomplete: isIncomplete(r),
      })),
      sourceHints: [...new Set(records.map(r => r.sourceUrl))].slice(0, 3) };
  });
  console.log(JSON.stringify(inventory, null, 2));
  process.exit(0);
}
// Keep the original snapshot intact for change detection during a standalone recheck.
const catalogue = new Map(saved.map(record => [recordKey(record), structuredClone(record)]));
const submitted = new Set();
const inputs = [], sources = [], conflicts = [];
let errors = 0;
if (syncing) {
  const batches = await Promise.all((values.venue ? [values.venue] : venues).map(async venue => {
    try {
      const rows = await fetchAwards(venue, year);
      const reconciled = reconcileAwards(saved, rows);
      return { venue, year, count: rows.length, ...reconciled };
    } catch (error) {
      return { venue, year, error: error.message };
    }
  }));
  for (const { accepted, conflicts: flagged, ...status } of batches) {
    sources.push(status);
    if (status.error) { errors++; continue; }
    inputs.push(accepted);
    conflicts.push(...flagged);
  }
}
for (const file of positionals) {
  const input = await read(file);
  assert(Array.isArray(input), 'Award import must be a JSON array');
  inputs.push(input);
}
for (const input of inputs) {
  for (const item of input) {
    const record = recordFrom(item);
    const key = recordKey(record);
    if (append) {
      assert(saved.some(r => r.venue === record.venue), 'Use the exact venue name from --list');
      assert(record.authors?.length && record.authors.length === item.authors.length, 'Missing award byline');
      const prior = [...catalogue.values()].find(r => r.venue === record.venue && r.year === record.year &&
        awardKey(r.award) === awardKey(record.award) &&
        (titleKey(r.title) === titleKey(record.title) || record.doi && r.doi === record.doi ||
          record.arxivId && r.arxivId === record.arxivId || record.paperUrl && r.paperUrl === record.paperUrl));
      if (prior) {
        if (titleKey(prior.title) !== titleKey(record.title) || !matchesAwardByline(prior, record)
          || ['doi', 'arxivId', 'announcedOn', 'paperUrl'].some(field =>
          record[field] && prior[field] && JSON.stringify(record[field]) !== JSON.stringify(prior[field]))) {
          conflicts.push({ venue: record.venue, year: record.year, title: record.title, award: record.award });
        }
        continue;
      }
    }
    submitted.add(key);
    const existing = catalogue.get(key);
    const merged = { ...existing, ...record };
    if (existing && ['doi', 'arxivId', 'paperTitle', 'paperYear', 'authors', 'authorAliases', ...(!syncing ? ['paperUrl'] : [])].some(field => JSON.stringify(existing[field]) !== JSON.stringify(merged[field]))) {
      delete merged.workIndex;
      delete merged.matchedAuthors;
    }
    catalogue.set(key, merged);
  }
}

const pending = [...catalogue].flatMap(([key, record]) =>
  (!record.workIndex || (syncing || values['recheck-partial']) && isIncomplete(record))
  && ((!syncing && !positionals.length) || submitted.has(key)) ? [record] : []);
if (!values['metadata-only'] && pending.length && (openAlexKey || !syncing)) {
  assert(openAlexKey, 'Set OPENALEX_API_KEY or use --metadata-only to add records for later resolution');
  errors += await resolveIdentifierBatches(pending);
  const unresolved = pending.filter(record => isIncomplete(record) && (record.workIndex || paperDois(record).length));
  for (let i = 0; i < unresolved.length; i += 4) {
    await Promise.all(unresolved.slice(i, i + 4).map(async record => {
      try { await resolveIdentifier(record); }
      catch (error) {
        errors++;
        console.error(`${record.venue} ${record.year} ${record.title}: ${error.message}`);
      }
    }));
  }
  if (!values['identifiers-only']) errors += await resolveTitleBatches(pending);
}

const output = [...catalogue.values()].sort((a, b) => a.venue.localeCompare(b.venue) || b.year - a.year
  || a.award.localeCompare(b.award) || a.title.localeCompare(b.title));
async function save(file, data) {
  const temp = new URL(`./paper-awards.${randomUUID()}.tmp`, file);
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
const before = new Map(saved.map(r => [recordKey(r), r]));
const changed = output.filter(r => JSON.stringify(r) !== JSON.stringify(before.get(recordKey(r))));
const result = { records: output.length, matched: output.filter(record => record.workIndex).length,
  added: output.length - saved.length, changed: changed.length, errors,
  ...(syncing || append ? { date: today, sources, conflicts, pending: pending.filter(isIncomplete).map(r => ({
    venue: r.venue, year: r.year, title: r.title, verified: r.matchedAuthors?.length ?? 0, authors: r.authors?.length ?? 0,
  })), metadataOnly: !openAlexKey || Boolean(values['metadata-only']) } : { venues: [...new Set(output.map(record => record.venue))] }) };
if (!values['dry-run']) {
  if (changed.length) {
    assert(output.length >= saved.length && before.size === saved.length, 'Duplicate keys in the existing award catalogue');
    assert.deepEqual(await read(target), saved, 'Award catalogue changed during sync, retry');
    await save(target, output);
  }
}
console.log(JSON.stringify(result));
if (syncing && errors) process.exitCode = 1;
