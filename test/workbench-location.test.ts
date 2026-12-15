import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/db/connection.js';
import { launchFile, workbenchLocation } from '../src/core/workbench-location.js';

test('fresh install, upgrade, override, and conflicting workbench locations', t => {
  mkdirSync(join(root, 'var'), { recursive: true });
  const dir = mkdtempSync(join(root, 'var', 'test-location-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = join(dir, 'var/review-preview/nov23.sqlite');
  const standard = join(dir, 'var/news.sqlite');
  assert.equal(workbenchLocation(dir).database, standard);
  mkdirSync(join(dir, 'var/review-preview'), { recursive: true });
  writeFileSync(legacy, '');
  assert.equal(workbenchLocation(dir).database, legacy);
  writeFileSync(standard, '');
  assert.throws(() => workbenchLocation(dir), /--db/);
  assert.equal(workbenchLocation(dir, { db: standard }).database, standard);
  writeFileSync(launchFile(dir), JSON.stringify({ database: 'var/review-preview/nov23.sqlite', port: 4321 }));
  const saved = workbenchLocation(dir);
  assert.equal(saved.database, legacy);
  assert.equal(saved.port, 4321);
  const override = workbenchLocation(dir, { db: standard, port: '4322' });
  assert.notEqual(override.databaseId, saved.databaseId);
  assert.equal(override.port, 4322);
  assert.throws(() => workbenchLocation(dir, { port: 65536 }), /端口/);
  writeFileSync(launchFile(dir), JSON.stringify({ database: 'var/missing.sqlite' }));
  assert.throws(() => workbenchLocation(dir), /不存在/);
  assert.equal(workbenchLocation(dir, { db: legacy }).database, legacy);
});

test('regular CLI commands use the saved workbench database and keep replay isolated', t => {
  mkdirSync(join(root, 'var'), { recursive: true });
  const dir = mkdtempSync(join(root, 'var', 'test-workbench-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['dist/src', 'dist/public', 'config', 'examples', 'src/db/migrations']) {
    cpSync(join(root, folder), join(dir, folder), { recursive: true });
  }
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    ['--no-warnings', 'dist/src/bin/news.js', ...args], { cwd: dir, encoding: 'utf8' }));
  const database = 'var/我的工作台 data/news.sqlite';
  mkdirSync(join(dir, 'var'));
  writeFileSync(join(dir, 'var/workbench-launch.json'), JSON.stringify({ database, port: 44321 }));
  assert.equal(cli('init', '--db', database).database, join(dir, database));
  assert.equal(cli('init').database, join(dir, database));
  const issue = '2026-11-23';
  cli('replay', '--issue', issue);
  assert.ok(existsSync(join(dir, 'var/replay/november-2026.sqlite')));
  assert.deepEqual(cli('inbox'), []);
  assert.ok(cli('export-collection-config', '--issue', issue, '--output', 'settings.json').configHash);
  assert.equal(cli('workbench-location').port, 44321);
  assert.equal(cli('init', '--db', ':memory:').database, ':memory:');
  assert.equal(cli('init', '--db', 'other.sqlite').database, join(dir, 'other.sqlite'));
  assert.equal(existsSync(join(dir, 'var/news.sqlite')), false);
  assert.equal(existsSync(join(dir, 'var/review-preview/nov23.sqlite')), false);
});
