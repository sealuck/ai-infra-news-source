import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../../', import.meta.url));

export function transaction<T>(db: DatabaseSync, callback: () => T): T {
  if (db.isTransaction) {
    const savepoint = 'nested_' + randomUUID().replaceAll('-', '');
    db.exec('SAVEPOINT ' + savepoint);
    try {
      const result = callback();
      db.exec('RELEASE ' + savepoint);
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO ' + savepoint + '; RELEASE ' + savepoint);
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE IF NOT EXISTS schema_migration (version TEXT PRIMARY KEY, checksum TEXT NOT NULL) STRICT');
    const directory = join(root, 'src', 'db', 'migrations');
    for (const file of readdirSync(directory).filter(name => /^\d+_.*\.sql$/.test(name)).sort()) {
      const sql = readFileSync(join(directory, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      transaction(db, () => {
        const existing = db.prepare('SELECT checksum FROM schema_migration WHERE version = ?').get(file);
        if (existing) {
          if (existing.checksum !== checksum) throw new Error('Applied migration changed: ' + file);
          return;
        }
        db.exec(sql);
        db.prepare('INSERT INTO schema_migration VALUES (?, ?)').run(file, checksum);
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
