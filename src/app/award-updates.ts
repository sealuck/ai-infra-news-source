import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CatalogPaperAward as Row } from './paper-award-catalog.js';

type Rules = { institutions: string[]; institutionDisplayNames: Record<string, string> };
type Data = { awards: Row[]; highlights: Rules };
type Manifest = { schema: 1; published: string; files: Record<string, string> };
type Snapshot = { manifest: Manifest; data: Data; base: string };
const endpoint = 'https://sealuck.github.io/ai-infra-news/data/awards/';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const key = (r: Row) => JSON.stringify([r.year, r.venue, r.award, r.title]).normalize('NFKC').toLowerCase();
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const cache = (root: string) => join(root, 'var', 'award-data');
function save(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: 'wx' });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

function validate(data: Data) {
  const { awards, highlights: h } = data;
  assert(Array.isArray(awards) && awards.length && new Set(awards.map(key)).size === awards.length);
  const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  for (const row of awards) {
    assert(Number.isInteger(row.year) && row.year >= 1900 && row.year <= 2100);
    assert([row.venue, row.award, row.title, row.sourceUrl].every(text) && URL.parse(row.sourceUrl)?.protocol === 'https:');
    assert(!row.authors || Array.isArray(row.authors) && row.authors.every(text));
    assert(!row.workIndex || /^https:\/\/openalex\.org\/W\d+$/.test(row.workIndex));
    assert(!row.matchedAuthors || Array.isArray(row.matchedAuthors) && row.matchedAuthors.every(a =>
      text(a.name) && /^https:\/\/openalex\.org\/A\d+$/.test(a.id)));
    assert(row.announcedOn === undefined || /^\d{4}-\d\d-\d\d$/.test(row.announcedOn));
  }
  assert(Array.isArray(h.institutions) && h.institutions.length && h.institutions.every(text));
  assert(h.institutionDisplayNames && typeof h.institutionDisplayNames === 'object' && !Array.isArray(h.institutionDisplayNames));
  const names = [...h.institutions, ...Object.keys(h.institutionDisplayNames)];
  assert(names.length < 2000 && names.every(n => text(n) && n.length <= 256) && Object.values(h.institutionDisplayNames).every(text));
  return data;
}

function bundled(root: string): Data {
  const { institutions, institutionDisplayNames = {} } = read(join(root, 'config/paper-credit-highlights.json'));
  return { awards: read(join(root, 'config/paper-awards.json')), highlights: { institutions, institutionDisplayNames } };
}

function split(data: Data) {
  const files = new Map<string, string>();
  for (const year of new Set(data.awards.map(r => r.year))) {
    files.set(year + '.json', JSON.stringify(data.awards.filter(r => r.year === year)));
  }
  files.set('highlights.json', JSON.stringify(data.highlights));
  return files;
}
const digests = (files: Map<string, string>) => Object.fromEntries([...files].map(([name, s]) => [name, hash(s)]));
const version = (files: Record<string, string>) => hash(JSON.stringify(Object.entries(files).sort()));

// Export only the public catalogue fields. Never publish local customizations or identity corrections.
function projected(data: Data) {
  data = { ...data };
  data.awards = data.awards.map(({year, venue, award, title, sourceUrl, authors, doi, arxivId, paperUrl, announcedOn, workIndex, matchedAuthors}) =>
    ({year, venue, award, title, sourceUrl, authors, doi, arxivId, paperUrl, announcedOn, workIndex,
      matchedAuthors: matchedAuthors?.map(({id, name}) => ({id, name}))}));
  return validate(data);
}
export function awardRelease(root: string) {
  const files = split(projected(bundled(root)));
  const manifest: Manifest = { schema: 1, published: new Date().toISOString(), files: digests(files) };
  files.set('manifest.json', JSON.stringify(manifest));
  return files;
}

function local(root: string) {
  const defaults = bundled(root);
  const base = hash(JSON.stringify(defaults));
  const file = join(cache(root), 'current.json');
  if (existsSync(file)) {
    try {
      const snapshot: Snapshot = read(file);
      if (snapshot.base === base && snapshot.manifest.schema === 1 &&
          version(digests(split(snapshot.data))) === version(snapshot.manifest.files)) {
        return { base, data: validate(snapshot.data), manifest: snapshot.manifest };
      }
    } catch { /* An interrupted or damaged cache must not prevent offline startup. */ }
  }
  return { base, data: defaults, manifest: undefined };
}

let loaded: { fingerprint: string; data: Data } | undefined;
export function effectiveAwards(root: string) {
  const paths = ['config/paper-awards.json', 'config/paper-credit-highlights.json', 'var/award-data/current.json',
    'var/overrides/paper-awards.json', 'var/overrides/paper-credit-highlights.json'];
  const fingerprint = root + paths.map(path => {
    const stat = statSync(join(root, path), {throwIfNoEntry: false});
    return stat && [stat.ino, stat.mtimeMs, stat.size].join(':');
  }).join('|');
  if (loaded?.fingerprint === fingerprint) return loaded.data;
  const {data} = local(root);
  try {
    loaded = {fingerprint, data: withOverrides(root, data)};
  } catch {
    console.warn('本地奖项补充格式有误，暂用公共数据。请检查 var/overrides/。');
    loaded = {fingerprint, data: validate(data)};
  }
  return loaded.data;
}

function withOverrides(root: string, original: Data) {
  const data = { ...original, highlights: { ...original.highlights } };
  const dir = join(root, 'var/overrides');
  const custom = join(dir, 'paper-awards.json');
  const rules = join(dir, 'paper-credit-highlights.json');
  if (existsSync(custom)) {
    const rows = new Map(data.awards.map(r => [key(r), r]));
    for (const row of read(custom)) rows.set(key(row), row);
    data.awards = [...rows.values()];
  }
  if (existsSync(rules)) {
    const { institutions = [], institutionDisplayNames = {}, exclude = [] } = read(rules);
    data.highlights.institutions = [...new Set([...data.highlights.institutions, ...institutions])].filter(n => !exclude.includes(n));
    data.highlights.institutionDisplayNames = {...data.highlights.institutionDisplayNames, ...institutionDisplayNames};
  }
  return validate(data);
}

export function setAwardAuto(root: string, enabled: boolean) {
  save(join(cache(root), 'auto.json'), enabled);
}
export function awardStatus(root: string) {
  const setting = join(cache(root), 'auto.json');
  const check = join(cache(root), 'check.json');
  const {manifest, data} = local(root);
  return { auto: !existsSync(setting) || read(setting) === true,
    checked: existsSync(check) ? String(read(check).checked) : '',
    version: manifest ? version(manifest.files).slice(0, 12) : '内置',
    count: data.awards.length, pending: data.awards.filter(r => !r.workIndex || !r.authors?.length ||
      r.authors.some(n => !r.matchedAuthors?.some(a => a.name === n))).length };
}

async function download(name: string, request: typeof fetch, signal: AbortSignal) {
  const response = await request(endpoint + name, { redirect: 'error', signal, cache: 'no-store' });
  assert(response.ok && response.body, 'HTTP ' + response.status);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert(size <= 8_000_000);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const active = new Map<string, Promise<string>>();
export function updateAwards(root: string, request = fetch, now = new Date()) {
  const job = active.get(root);
  if (job) return job;
  const task = sync(root, request, now).finally(() => active.delete(root));
  active.set(root, task);
  return task;
}
async function sync(root: string, request: typeof fetch, now: Date) {
  const signal = AbortSignal.timeout(45000);
  const next: Manifest = JSON.parse(await download('manifest.json', request, signal));
  assert(next.schema === 1 && typeof next.published === 'string' && Number.isFinite(Date.parse(next.published)));
  assert(next.files && typeof next.files === 'object' && !Array.isArray(next.files));
  const names = Object.keys(next.files);
  assert(names.includes('highlights.json') && names.length >= 2 && names.length <= 202);
  assert(names.every(n => /^(?:19\d\d|20\d\d|2100|highlights)\.json$/.test(n) && /^[a-f0-9]{64}$/.test(next.files[n])));
  const {base, data, manifest} = local(root);
  const files = split(manifest ? data : projected(data));
  const changed = version(digests(files)) !== version(next.files);
  if (changed) {
    assert(!manifest || Date.parse(next.published) > Date.parse(manifest.published), '旧版本');
    const awards: Row[] = [];
    let highlights = data.highlights;
    for (const name of names) {
      let s = files.get(name);
      if (!s || hash(s) !== next.files[name]) s = await download(name, request, signal);
      assert(hash(s) === next.files[name], '校验失败');
      const rows = JSON.parse(s);
      if (name === 'highlights.json') highlights = rows;
      else {
        assert(Array.isArray(rows) && rows.length && rows.every(r => r.year + '.json' === name));
        for (const row of rows) awards.push(row);
      }
    }
    const updated = validate({awards, highlights});
    assert(awards.length >= data.awards.length && [...files.keys()].every(name => names.includes(name)), '清单不完整');
    const latest = local(root);
    assert(latest.base === base && latest.manifest?.published === manifest?.published, '数据已变更，请重试');
    save(join(cache(root), 'current.json'), {base, manifest: next, data: updated});
  }
  save(join(cache(root), 'check.json'), { checked: now.toISOString() });
  return changed ? 'updated' : 'current';
}

export async function monthlyAwards(root: string, request = fetch, now = new Date()) {
  const status = awardStatus(root);
  const month = (date: Date) => date.getFullYear() * 12 + date.getMonth();
  if (!status.auto || status.checked && month(new Date(status.checked)) >= month(now)) return 'skipped';
  return updateAwards(root, request, now);
}

if (import.meta.main) {
  try {
    const result = await updateAwards(process.cwd());
    console.log(result === 'updated' ? '奖项库更新完成。' : '奖项库已是最新。', awardStatus(process.cwd()));
  } catch (error) {
    console.error('更新失败，继续使用已有奖项库。', error instanceof Error ? error.message : '');
    process.exitCode = 1;
  }
}
