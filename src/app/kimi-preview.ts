import type { DatabaseSync } from 'node:sqlite';
import { fetchKimiAnswers, kimiPage, type KimiAnswer } from '../collectors/kimi.js';
import { parseJson } from '../core/json.js';
import { transaction } from '../db/connection.js';

export function readKimiPreview(db: DatabaseSync, key: string) {
  const source = kimiPage(key);
  const row = db.prepare('SELECT * FROM kimi_preview WHERE paper_key = ?').get(key);
  const answers = row?.answers_json ? parseJson(String(row.answers_json)) as KimiAnswer[] : [];
  return { source, answers, status: answers.length ? 'ready' : row?.last_error ? 'unavailable' : 'pending',
    checkedAt: row?.checked_at_utc ?? null };
}

export async function previewKimi(db: DatabaseSync, key: string) {
  kimiPage(key);
  const now = new Date();
  const observed = now.toISOString();
  const lease = new Date(now.getTime() + 125_000).toISOString();
  const claimed = transaction(db, () => {
    if (db.prepare(
      "SELECT 1 FROM kimi_preview WHERE answers_json IS NULL AND retry_after_utc > ? " +
      "AND (last_error IS NULL OR last_error LIKE 'Error: Kimi HTTP 429%')",
    ).get(observed)) return false;
    return db.prepare(
      'INSERT INTO kimi_preview VALUES (?, NULL, ?, ?, NULL) ON CONFLICT(paper_key) DO UPDATE SET ' +
      'checked_at_utc = excluded.checked_at_utc, retry_after_utc = excluded.retry_after_utc, last_error = NULL ' +
      'WHERE answers_json IS NULL AND retry_after_utc <= ?',
    ).run(key, observed, lease, observed).changes === 1;
  });
  if (!claimed) return readKimiPreview(db, key);

  const save = db.prepare('UPDATE kimi_preview SET answers_json = ?, retry_after_utc = ?, last_error = ? WHERE paper_key = ? AND retry_after_utc = ?');
  try {
    save.run(JSON.stringify(await fetchKimiAnswers(key)), null, null, key, lease);
  } catch (error) {
    const retry = new Date(Date.now() + 60 * 60_000).toISOString();
    save.run(null, retry, String(error), key, lease);
  }
  return readKimiPreview(db, key);
}
