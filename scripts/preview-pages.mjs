import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { publicSnapshot } from '../dist/src/app/public-snapshot.js';
import { DEFAULT_HISTORY_MONTHS, historyPageSize, latestEdition, listHistoryPage, listItems, listTopics } from '../dist/src/app/queries.js';
import { beijingDate } from '../dist/src/core/time.js';
import { targetOptions } from '../dist/src/app/entries.js';
import { bylineIndex } from '../dist/src/app/byline-index.js';
import { entrySearchIndex } from '../dist/src/app/entry-search.js';
import { hash, writeJsonFile } from '../dist/src/core/json.js';
import { workbenchLocation } from '../dist/src/core/workbench-location.js';
import { root } from '../dist/src/db/connection.js';
import { createReviewServer } from '../dist/src/web/server.js';
import { cards } from '../dist/src/web/views.js';
import { readingCards } from '../dist/src/web/workspace.js';
import { analyticsPage, validateAnalyticsSnapshot } from '../dist/src/web/analytics.js';
import { fetchPublicAnalytics } from './public-analytics.mjs';
import { awardRelease } from '../dist/src/app/award-updates.js';

const { positionals: [from, through, portArg], values } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: 'string' },
    'include-archives': { type: 'boolean' },
    'include-labels': { type: 'boolean' },
    'build-only': { type: 'boolean' },
    'analytics-snapshot': { type: 'string' },
  },
});
assert(from && through, 'Expected YYYY-MM-DD YYYY-MM-DD [port]');
const port = portArg === undefined ? 4343 : Number(portArg);
assert(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid preview port');
const base = '/ai-infra-news/';
const includeArchives = Boolean(values['include-archives']);
const includeLabels = Boolean(values['include-labels']);
try {
  process.loadEnvFile(join(root, '.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const credentialNames = ['OPENALEX_API_KEY', 'AI_NEWS_LLM_API_KEY', 'DEEPSEEK_API_KEY', process.env.AI_NEWS_LLM_API_KEY_ENV?.trim(), 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN',
  'AI_NEWS_PAGES_TOKEN', 'KOYEB_TOKEN', 'NORTHFLANK_API_TOKEN', 'CLOUDFLARE_ANALYTICS_API_TOKEN'];
const credentials = credentialNames.filter(Boolean).map(name => process.env[name]?.trim()).filter(value => value?.length >= 8);
const analyticsToken = values['build-only'] ? process.env.CLOUDFLARE_WEB_ANALYTICS_SITE_TOKEN?.trim() : undefined;
assert(!analyticsToken || /^[a-f\d]{32}$/i.test(analyticsToken), 'Expected the Cloudflare Web Analytics site token from the HTML snippet');
const analytics = analyticsToken ? '<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\''
  + JSON.stringify({ token: analyticsToken, spa: false }) + '\'></script>' : '';
const privateContent = /(?:github_pat_[a-z0-9_]{20,}|gh[pousr]_[a-z0-9]{20,}|\bsk-(?:proj-|svcacct-)?[a-z0-9_-]{20,}|https?:\/\/(?:localhost|127\.0\.0\.1|(?:www\.)?chatgpt\.com\/)|[a-z]:[\\/]+users[\\/])/i;
const analyticsEndpoint = process.env.AI_NEWS_ANALYTICS_ENDPOINT?.trim();
let localAnalytics = false;
if (analyticsEndpoint) {
  const endpoint = new URL(analyticsEndpoint);
  localAnalytics = !values['build-only'] && endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1';
  assert((endpoint.protocol === 'https:' || localAnalytics) && endpoint.pathname === '/stats.json'
    && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, 'Expected a public HTTPS stats.json URL');
}
async function initialAnalyticsSnapshot() {
  if (values['analytics-snapshot']) {
    return validateAnalyticsSnapshot(JSON.parse(await readFile(resolve(values['analytics-snapshot']), 'utf8')));
  }
  if (!analyticsEndpoint) return fetchPublicAnalytics(base);
  if (!values['build-only']) return null;
  const cacheFile = join(root, 'var', 'public-analytics-snapshot.json');
  let previous;
  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
    if (cached.endpoint === analyticsEndpoint) previous = validateAnalyticsSnapshot(cached.snapshot);
  } catch { /* No usable snapshot from a previous export. */ }
  let latest;
  try {
    const response = await fetch(analyticsEndpoint, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (response.ok) latest = validateAnalyticsSnapshot(await response.json());
  } catch { /* Try the original analytics provider when the Worker is unreachable. */ }
  if (!latest) {
    try {
      const direct = await fetchPublicAnalytics(base);
      if (direct) latest = validateAnalyticsSnapshot(direct);
    } catch { /* Keep the last successful export. */ }
  }
  if (!latest || previous && Date.parse(previous.updatedAt) >= Date.parse(latest.updatedAt)) return previous ?? null;
  try { writeJsonFile(cacheFile, { endpoint: analyticsEndpoint, snapshot: latest }); }
  catch { /* The current export still has a valid snapshot. */ }
  return latest;
}
const { database } = workbenchLocation(root, { db: values.db ? resolve(values.db) : values.db });
const analyticsSnapshot = await initialAnalyticsSnapshot();
const db = publicSnapshot(database, from, through, { includeArchives, includeLabels });
await mkdir(join(root, 'var'), { recursive: true });
const output = await mkdtemp(join(root, 'var', 'pages-preview-'));
const renderer = createReviewServer(db, 0, { readOnly: true, publicLabels: includeLabels });
renderer.listen(0, '127.0.0.1');
await once(renderer, 'listening');
const rendererUrl = 'http://127.0.0.1:' + renderer.address().port;

const listRoutes = new Map([['/inbox', 'current'], ['/history', 'history'], ['/archive', 'archived']]);
const eventPath = id => /^arxiv:(\d{4}\.\d{4,5})$/.test(id)
  ? 'events/arxiv-' + id.slice(6) + '/'
  : 'events/id-' + Buffer.from(id).toString('base64url') + '/';

function relocate(html) {
  return html.replace(/\b(href|src)="(\/(?!\/)[^"?#]*)([^"]*)"/g, (attribute, kind, path, suffix) => {
    if (path.startsWith(base)) return attribute;
    const target = path.startsWith('/events/') ? eventPath(decodeURIComponent(path.slice(8)))
      : listRoutes.has(path) ? path.slice(1) + '/' : path.slice(1);
    return kind + '="' + base + target + suffix + '"';
  });
}

async function write(path, content) {
  if (/\.(html|json)$/.test(path)) {
    const scanned = localAnalytics && path === 'stats/index.html'
      ? content.replace(' data-analytics-url="' + analyticsEndpoint + '"', '') : content;
    assert(!privateContent.test(scanned) && !credentials.some(value => content.includes(value)), 'Private value in generated ' + path);
  }
  const target = join(output, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function render(path) {
  const response = await fetch(rendererUrl + path, { redirect: 'manual' });
  assert.equal(response.status, 200, 'Could not render ' + path);
  return response.text();
}

async function writePage(path, html) {
  if (path !== 'stats/index.html') {
    html = html.replace('</main>', '<footer class="reader-footer"><a href="' + base + 'stats/">访问统计</a></footer></main>');
  }
  if (analytics) {
    assert(html.includes('</body>'), 'Missing body in ' + path);
    html = html.replace('</body>', analytics + '</body>');
  }
  await write(path, html);
}

const scopeOptions = { publicEditions: true, includeLabels };
const scopes = { current: listItems(db, 'current', scopeOptions), history: [], archived: listItems(db, 'archived', { includeLabels }) };
try {
  const cutoff = latestEdition(db);
  const historyIssues = new Map();
  for (const row of db.prepare(`
    SELECT item.revision_id, date(report.cutoff_utc, '+8 hours') AS date, item.rank, item.section
    FROM daily_report_item item JOIN daily_report report ON report.id = item.report_id
    WHERE report.time_zone = 'Asia/Shanghai' AND report.cutoff_utc < ?
    ORDER BY report.cutoff_utc, item.rank
  `).all(cutoff)) {
    const issues = historyIssues.get(row.revision_id) ?? [];
    issues.push(row);
    historyIssues.set(row.revision_id, issues);
  }
  let cursor;
  do {
    const page = listHistoryPage(db, { ...scopeOptions, from: '0001-01-01', through }, cursor);
    scopes.history.push(...page.rows);
    cursor = page.next;
  } while (cursor);

  const topics = new Map(listTopics(db).map(topic => [topic.id, topic]));
  const eventKinds = new Map(db.prepare('SELECT id, kind FROM event').all().map(row => [row.id, row.kind]));
  const targets = new Map();
  const signatures = bylineIndex(db);
  const documents = entrySearchIndex(db);
  for (const role of ['organization', 'author']) {
    for (const option of signatures[role]) for (const revision of option.revisions) {
      const target = targets.get(revision) ?? {};
      (target[role] ??= []).push(...option.ids);
      targets.set(revision, target);
    }
  }
  const projectAliases = new Map();
  for (const option of targetOptions(db, ['project'])) for (const id of option.ids) projectAliases.set(id, option.ids);
  for (const row of db.prepare("SELECT revision_id, target_id FROM effective_revision_target WHERE role = 'project'").all()) {
    const target = targets.get(row.revision_id) ?? {};
    (target.project ??= []).push(...(projectAliases.get(row.target_id) ?? [row.target_id]));
    targets.set(row.revision_id, target);
  }
  const detailIds = new Set();
  const figures = new Set();
  const paperTitles = new Map();
  const currentDetails = new Set();
  let currentManifest;
  for (const [scope, rows] of Object.entries(scopes)) {
    const records = [];
    const renderCard = entry => relocate(cards([entry], id => String(topics.get(id)?.label ?? id), scope === 'history', '', true));
    for (let start = 0; start < rows.length; start += historyPageSize) {
      const batch = rows.slice(start, start + historyPageSize);
      const chunk = start / historyPageSize;
      const entries = readingCards(db, batch, true);
      const fragments = entries.map(entry => {
        if (entry.figure) figures.add(entry.figure.src);
        if (entry.hasDetail) detailIds.add(entry.event_id);
        if (scope === 'current' && entry.hasDetail) currentDetails.add(entry.event_id);
        if (entry.hasDetail && /^arxiv:\d{4}\.\d{4,5}$/.test(entry.event_id)) {
          const path = base + eventPath(entry.event_id);
          if (!paperTitles.has(path)) paperTitles.set(path, entry.title);
        }
        return renderCard(entry);
      });
      batch.forEach((row, index) => {
        const ancestry = [];
        const doc = documents.get(row.revision_id);
        for (let id = row.topic_id; id; id = topics.get(id)?.parent_id) ancestry.push(id);
        // Keep one search record per revision. Reprints can have a different date, rank and section.
        const issues = scope === 'history' ? historyIssues.get(row.revision_id) : undefined;
        const reprints = issues?.slice(1).map(({ date, rank, section }) => {
          const card = renderCard({ ...entries[index], included_on: date, report_section: section });
          return { date, rank, index: fragments.push(card) - 1 };
        });
        records.push({
          chunk, index, kind: eventKinds.get(row.event_id), date: scope === 'history' ? row.included_on : row.date,
          ...(issues ? { rank: issues[0].rank } : {}),
          ...(reprints?.length ? { reprints } : {}),
          title: row.title, text: [doc?.text, ...row.labels].join(' '),
          ...(doc?.eventId.startsWith('arxiv:') ? { eventId: doc.eventId, revisionKey: doc.revisionKey } : {}),
          topics: ancestry, labels: row.labels, targets: targets.get(row.revision_id) ?? {},
        });
      });
      await write('data/' + scope + '-' + chunk + '.json', JSON.stringify(fragments));
    }
    // The export range can end after the latest edition. Match the rendered page's default history window.
    const manifest = { through: scope === 'history' ? beijingDate(cutoff) : through,
      defaultMonths: DEFAULT_HISTORY_MONTHS, pageSize: historyPageSize, includeLabels, records };
    if (scope === 'current') currentManifest = manifest;
    else await write('data/' + scope + '.json', JSON.stringify(manifest));
  }

  for (const src of figures) {
    assert(/^\/assets\/figures\/[a-f0-9]{64}\.(?:jpg|webp|png)$/.test(src));
    const response = await fetch(rendererUrl + src, { redirect: 'error' });
    assert.equal(response.status, 200, 'Could not export ' + src);
    await write(src.slice(1), Buffer.from(await response.arrayBuffer()));
  }
  for (const [path, scope] of listRoutes) {
    const html = relocate(await render(path)).replace('<body class="listing-page">', '<body class="listing-page" data-pages-list="' + scope + '">')
      .replace('data-history-next', 'data-pages-next')
      .replace('<script src="' + base + 'app.js" defer></script>', '<script type="module" src="' + base + 'pages-client.js"></script>');
    await writePage(path.slice(1) + '/index.html', html);
    if (scope === 'current') await writePage('index.html', html);
  }
  const detailHashes = [];
  for (const id of detailIds) {
    const html = relocate(await render('/events/' + encodeURIComponent(id)));
    if (currentDetails.has(id)) detailHashes.push(hash(html));
    await writePage(eventPath(id) + 'index.html', html);
  }
  await write('data/current.json', JSON.stringify({ ...currentManifest, detailsHash: hash(detailHashes) }));
  await writePage('stats/index.html', relocate(analyticsPage(analyticsSnapshot, paperTitles, analyticsEndpoint)));
  if (analyticsEndpoint) {
    await write('data/analytics-titles.json', JSON.stringify(Object.fromEntries(paperTitles)));
    await write('analytics-client.js', await readFile(join(root, 'scripts', 'analytics-client.js'), 'utf8'));
  }
  for (const [name, content] of awardRelease(root)) await write('data/awards/' + name, content);
  await write('app.js', await render('/app.js'));
  await cp(join(root, 'dist', 'public', 'search.js'), join(output, 'search.js'));
  await cp(join(root, 'scripts', 'pages-preview-client.js'), join(output, 'pages-client.js'));
  const katex = join(root, 'node_modules', 'katex', 'dist');
  for (const file of ['katex.min.css', 'katex.min.js', 'contrib/auto-render.min.js', 'fonts']) {
    const target = join(output, 'assets', 'katex', file);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(katex, file), target, { recursive: true });
  }
  await cp(join(katex, '..', 'LICENSE'), join(output, 'assets', 'katex', 'LICENSE.txt'));
  const labels = db.prepare('SELECT COUNT(DISTINCT label_key) AS count FROM entry_label').get().count;
  console.log(JSON.stringify({ output, current: scopes.current.length, history: scopes.history.length,
    archived: scopes.archived.length, details: detailIds.size, labels }));
} finally {
  await new Promise(resolve => renderer.close(resolve));
  db.close();
}

if (values['build-only']) process.exit(0);

const mime = new Map([['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.json', 'application/json; charset=utf-8'], ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'], ['.ttf', 'font/ttf'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.webp', 'image/webp']]);
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith(base)) return res.writeHead(404).end();
    const file = resolve(output, decodeURIComponent(url.pathname.slice(base.length)));
    if (file !== output && !file.startsWith(output + sep)) return res.writeHead(404).end();
    const directory = (await stat(file)).isDirectory();
    if (directory && !url.pathname.endsWith('/')) return res.writeHead(301, { Location: url.pathname + '/' + url.search }).end();
    const path = directory ? join(file, 'index.html') : file;
    const content = await readFile(path);
    res.writeHead(200, { 'Content-Type': mime.get(extname(path)) ?? 'application/octet-stream', 'Content-Length': content.length, 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : content);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(port, '127.0.0.1', () => console.log('Pages preview: http://127.0.0.1:' + server.address().port + base));
