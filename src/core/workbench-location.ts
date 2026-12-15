import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readJson } from './json.js';

export function launchFile(root: string) {
  return join(root, 'var', 'workbench-launch.json');
}

export function workbenchLocation(root: string, requested: { db?: string; port?: number | string } = {}) {
  const preferences = launchFile(root);
  const saved = existsSync(preferences) ? readJson(preferences) as { port?: number; database?: string } : {};
  const port = requested.port ?? saved?.port;
  assert(port === undefined || /^\d{1,5}$/.test(String(port)) && Number(port) >= 1 && Number(port) <= 65535,
    '端口必须是 1 到 65535 之间的整数。');
  let database = requested.db ?? saved?.database;
  if (database === undefined) {
    const standard = join(root, 'var', 'news.sqlite');
    const legacy = join(root, 'var', 'review-preview', 'nov23.sqlite');
    assert(!existsSync(legacy) || !existsSync(standard),
      '发现两份资讯库，请用 --db 明确指定 var/news.sqlite 或 var/review-preview/nov23.sqlite。');
    database = existsSync(legacy) ? legacy : standard;
  }
  assert(typeof database === 'string' && database.trim(), '数据库路径不能为空。');
  if (database !== ':memory:') database = resolve(root, database);
  assert(requested.db !== undefined || !saved?.database || existsSync(database),
    '上次启动的资讯库不存在，请检查路径或通过 --db 指定数据库。');
  const key = process.platform === 'win32' ? database.replaceAll('\\', '/').toLowerCase() : database;
  return { database, databaseId: createHash('sha256').update(key).digest('hex'),
    port: port === undefined ? undefined : Number(port) };
}
