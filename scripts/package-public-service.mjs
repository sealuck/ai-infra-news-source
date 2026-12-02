import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup } from 'node:sqlite';
import { publicSnapshot } from '../dist/src/app/public-snapshot.js';
import { root } from '../dist/src/db/connection.js';

const [from, through] = process.argv.slice(2);
assert(from && through, 'Usage: npm run package:public-service -- YYYY-MM-DD YYYY-MM-DD');
const source = join(root, 'var', 'review-preview', 'nov23.sqlite');
const db = publicSnapshot(source, from, through, { includeArchives: false });
try {
  const data = db.prepare('SELECT count(*) AS entries FROM daily_report_item').get();
  assert(data.entries > 0, 'No approved editions to package');
  const text = db.prepare(`SELECT summary_json AS data FROM event_revision
    UNION ALL SELECT evidence_json FROM paper_reading UNION ALL SELECT translation FROM paper_abstract_translation
    UNION ALL SELECT payload_json FROM source_record UNION ALL SELECT canonical_url FROM source_record`).all()
    .map(row => row.data).join('\n');
  if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
  const secretNames = ['OPENALEX_API_KEY', 'AI_NEWS_LLM_API_KEY', 'AI_NEWS_PAGES_TOKEN', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'KOYEB_TOKEN', 'NORTHFLANK_API_TOKEN'];
  assert(!secretNames.some(key => process.env[key]?.length >= 8 && text.includes(process.env[key])), 'A configured credential appears in the public snapshot');
  assert(!/(?:github_pat_[a-z0-9_]{20,}|gh[pousr]_[a-z0-9]{20,}|sk-(?:proj-|svcacct-)?[a-z0-9_-]{20,}|https?:\/\/(?:localhost|127\.0\.0\.1|(?:www\.)?chatgpt\.com\/)|[a-z]:[\\/]+users[\\/])/i.test(text),
    'The public snapshot contains a private link, local path, or credential-like value');

  const bundle = mkdtempSync(join(root, 'var', 'public-service-'));
  const files = ['package.json', 'package-lock.json', 'dist/src/bin/public-service.js',
    ...['app', 'collectors', 'core', 'db', 'web'].map(name => 'dist/src/' + name), 'dist/public/search.js',
    ...['paper-interests', 'source-presentation', 'news-policy'].map(name => 'config/' + name + '.json')];
  for (const file of files) {
    const destination = join(bundle, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, file), destination, { recursive: true });
  }
  mkdirSync(join(bundle, 'data'));
  await backup(db, join(bundle, 'data', 'public.sqlite'));
  writeFileSync(join(bundle, 'Dockerfile'), [
    'FROM node:24.14.1-bookworm-slim', 'WORKDIR /app', 'COPY package.json package-lock.json ./',
    'RUN npm ci --omit=dev', 'COPY config ./config', 'COPY dist ./dist', 'COPY data ./data',
    'USER node', 'ENV PORT=8000', 'EXPOSE 8000', 'CMD ["node", "dist/src/bin/public-service.js"]', '',
  ].join('\n'));
  console.log(JSON.stringify({ bundle, entries: data.entries, from, through }));
} finally {
  db.close();
}
