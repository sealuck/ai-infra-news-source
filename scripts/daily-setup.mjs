import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { readJson, writeJsonFile } from '../dist/src/core/json.js';
import { dateOnly } from '../dist/src/core/time.js';
import { workbenchLocation } from '../dist/src/core/workbench-location.js';
import { root } from '../dist/src/db/connection.js';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { db: { type: 'string' } } });
const [mode = 'status', owner, from] = positionals;
const { database } = workbenchLocation(root, { db: values.db });
const file = database + '.schedule.json';
const config = existsSync(file) ? readJson(file) : {};
assert(config && typeof config === 'object' && !Array.isArray(config), '请先检查配置文件 ' + file);
if (mode === 'pages') {
  assert(positionals.length === 3 && /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(owner),
    '用法 npm run daily:setup -- pages GitHub用户名 YYYY-MM-DD');
  const sameOwner = config.pages?.owner?.toLowerCase() === owner.toLowerCase();
  config.pages = { owner, from: dateOnly(from), archives: sameOwner && config.pages.archives === true,
    labels: sameOwner && config.pages.labels === true };
  config.enabled = true;
} else {
  assert(['local', 'off', 'status'].includes(mode) && positionals.length <= 1,
    '用法 npm run daily:setup -- status | local | off | pages GitHub用户名 YYYY-MM-DD');
  if (mode !== 'status') {
    config.enabled = mode === 'local';
    delete config.pages;
  }
}
if (mode !== 'status') writeJsonFile(file, config);
console.log('配置文件', file);
console.log('定时日报', config.enabled === true ? '已启用，需保持工作台运行' : '已关闭');
console.log('公开同步', config.pages ? config.pages.owner + '/ai-infra-news，起始日期 ' + config.pages.from : '已关闭');
if (config.pages) console.log('包含归档', config.pages.archives === true, '包含标签', config.pages.labels === true);
