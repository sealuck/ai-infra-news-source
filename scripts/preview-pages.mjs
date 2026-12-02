import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { publicSnapshot } from '../dist/src/app/public-snapshot.js';
import { DEFAULT_HISTORY_MONTHS, historyPageSize, listHistoryPage, listItems, listTopics } from '../dist/src/app/queries.js';
import { targetOptions } from '../dist/src/app/entries.js';
import { root } from '../dist/src/db/connection.js';
import { createReviewServer } from '../dist/src/web/server.js';
import { cards } from '../dist/src/web/views.js';
import { readingCards } from '../dist/src/web/workspace.js';

const { positionals: [from, through, portArg], values } = parseArgs({
  allowPositionals: true,
  options: {
    db: { type: 'string' },
    'include-archives': { type: 'boolean' },
    'include-labels': { type: 'boolean' },
    'build-only': { type: 'boolean' },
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
const credentialNames = ['OPENALEX_API_KEY', 'AI_NEWS_LLM_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN',
  'AI_NEWS_PAGES_TOKEN', 'KOYEB_TOKEN', 'NORTHFLANK_API_TOKEN'];
const credentials = credentialNames.map(name => process.env[name]?.trim()).filter(value => value?.length >= 8);
const privateContent = /(?:github_pat_[a-z0-9_]{20,}|gh[pousr]_[a-z0-9]{20,}|sk-(?:proj-|svcacct-)?[a-z0-9_-]{20,}|https?:\/\/(?:localhost|127\.0\.0\.1|(?:www\.)?chatgpt\.com\/)|[a-z]:[\\/]+users[\\/])/i;
const database = values.db ? resolve(values.db) : join(root, 'var', 'review-preview', 'nov23.sqlite');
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
    const target = path.startsWith('/events/') ? eventPath(decodeURIComponent(path.slice(8)))
      : listRoutes.has(path) ? path.slice(1) + '/' : path.slice(1);
    return kind + '="' + base + target + suffix + '"';
  });
}

async function write(path, content) {
  if (/\.(html|json)$/.test(path)) {
    assert(!privateContent.test(content) && !credentials.some(value => content.includes(value)), 'Private value in generated ' + path);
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

const scopeOptions = { publicEditions: true, includeLabels };
const scopes = { current: listItems(db, 'current', scopeOptions), history: [], archived: listItems(db, 'archived') };
try {
  let cursor;
  do {
    const page = listHistoryPage(db, { ...scopeOptions, from: '0001-01-01', through }, cursor);
    scopes.history.push(...page.rows);
    cursor = page.next;
  } while (cursor);

  const topics = new Map(listTopics(db).map(topic => [topic.id, topic]));
  const eventKinds = new Map(db.prepare('SELECT id, kind FROM event').all().map(row => [row.id, row.kind]));
  const targetAliases = new Map();
  for (const [role, kinds] of [['organization', ['organization', 'team']], ['author', ['person']], ['project', ['project']]]) {
    for (const option of targetOptions(db, kinds)) {
      for (const id of option.ids) targetAliases.set(role + '\0' + id, option.ids);
    }
  }
  const targets = new Map();
  for (const row of db.prepare("SELECT revision_id, role, target_id FROM effective_revision_target WHERE role IN ('organization','author','project')").all()) {
    const target = targets.get(row.revision_id) ?? {};
    (target[row.role] ??= []).push(...(targetAliases.get(row.role + '\0' + row.target_id) ?? [row.target_id]));
    targets.set(row.revision_id, target);
  }
  const detailIds = new Set();
  for (const [scope, rows] of Object.entries(scopes)) {
    const records = [];
    for (let start = 0; start < rows.length; start += historyPageSize) {
      const batch = rows.slice(start, start + historyPageSize);
      const chunk = start / historyPageSize;
      const entries = readingCards(db, batch, true);
      const fragments = entries.map(entry => {
        if (entry.hasDetail) detailIds.add(entry.event_id);
        return relocate(cards([entry], id => String(topics.get(id)?.label ?? id), scope === 'history', '', true));
      });
      await write('data/' + scope + '-' + chunk + '.json', JSON.stringify(fragments));
      batch.forEach((row, index) => {
        const ancestry = [];
        for (let id = row.topic_id; id; id = topics.get(id)?.parent_id) ancestry.push(id);
        records.push({
          chunk, index, kind: eventKinds.get(row.event_id), date: scope === 'history' ? row.included_on : row.date,
          title: row.title, text: JSON.stringify(row.summary) + ' ' + row.reason_to_read,
          topics: ancestry, labels: row.labels, targets: targets.get(row.revision_id) ?? {},
        });
      });
    }
    await write('data/' + scope + '.json', JSON.stringify({ through, defaultMonths: DEFAULT_HISTORY_MONTHS, pageSize: historyPageSize, records }));
  }

  for (const [path, scope] of listRoutes) {
    const html = relocate(await render(path)).replace('<body class="listing-page">', '<body class="listing-page" data-pages-list="' + scope + '">')
      .replace('data-history-next', 'data-pages-next')
      .replace('<script src="' + base + 'app.js" defer></script>', '<script type="module" src="' + base + 'pages-client.js"></script>');
    await write(path.slice(1) + '/index.html', html);
    if (scope === 'current') await write('index.html', html);
  }
  for (const id of detailIds) await write(eventPath(id) + 'index.html', relocate(await render('/events/' + encodeURIComponent(id))));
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
  ['.woff', 'font/woff'], ['.ttf', 'font/ttf']]);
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
