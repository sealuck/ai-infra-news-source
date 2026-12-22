import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { root } from '../db/connection.js';

// Separate from the workbench database. The OS releases the lock on a crash.
// Only the caller waiting for arXiv sleeps, never GitHub, X or other feeds.
export async function pacedArxiv<T>(request: () => Promise<T>, signal: AbortSignal,
  file = join(root, 'var', 'arxiv-pacing.sqlite')) {
  mkdirSync(dirname(file), { recursive: true });
  const gate = new DatabaseSync(file);
  try {
    gate.exec('PRAGMA busy_timeout=0');
    for (;;) {
      signal.throwIfAborted();
      try { gate.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (!(error instanceof Error && 'errcode' in error && error.errcode === 5)) throw error;
        await delay(100, undefined, { signal });
      }
    }
    gate.exec('CREATE TABLE IF NOT EXISTS pacing (id INTEGER PRIMARY KEY, next_ms INTEGER NOT NULL)');
    const next = Number(gate.prepare('SELECT next_ms FROM pacing WHERE id=1').get()?.next_ms ?? 0);
    if (next > Date.now()) await delay(Math.min(3000, next - Date.now()), undefined, { signal });
    signal.throwIfAborted();
    gate.prepare('INSERT OR REPLACE INTO pacing VALUES(1,?)').run(Date.now() + 3000);
    try { return await request(); }
    finally { gate.exec('COMMIT'); }
  } finally { gate.close(); }
}
