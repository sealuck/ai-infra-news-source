import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { issueWindow } from '../core/time.js';
import { articleFigures, figureSources, figureUrl, type FigureSource } from '../collectors/news-figures.js';
import { readManualSource, readSourceImage } from '../collectors/manual-source.js';

type FigureReader = { page: typeof readManualSource; image: typeof readSourceImage };
export type EntryFigure = { src: string; source: string; description: string; width: number; height: number };

export function entryFigures(db: DatabaseSync, ids: string[]) {
  const figures = new Map<string, EntryFigure>();
  if (!ids.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='entry_figure'").get()) return figures;
  for (const row of db.prepare(`SELECT revision_id, source_url, digest, format, description, width, height
      FROM entry_figure WHERE revision_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))) {
    const source = figureUrl(String(row.source_url));
    if (!source || !/^[a-f0-9]{64}$/.test(String(row.digest))) continue;
    figures.set(String(row.revision_id), { src: '/assets/figures/' + row.digest + '.' + row.format,
      source, description: String(row.description), width: Number(row.width), height: Number(row.height) });
  }
  return figures;
}

// Read only evidence attached to these published revisions. Do not fetch anything on a page view.
export async function enrichNewsFigures(db: DatabaseSync, issue?: string,
  read: FigureReader = { page: readManualSource, image: readSourceImage }) {
  const cutoff = issue ? issueWindow(issue).until : null;
  const rows = db.prepare(`WITH published AS (
      SELECT DISTINCT i.revision_id FROM daily_report_item i JOIN daily_report d ON d.id = i.report_id
      WHERE d.time_zone='Asia/Shanghai' AND (? IS NULL OR d.cutoff_utc = ?)
    ) SELECT r.id, r.title, json_extract(r.summary_json, '$.digest') AS digest, s.source, s.canonical_url, s.payload_json
    FROM published p JOIN event_revision r ON r.id = p.revision_id
    JOIN event t ON t.id = r.event_id
    JOIN revision_evidence e ON e.revision_id = r.id JOIN source_record s ON s.id = e.source_record_id
    WHERE t.kind <> 'paper' AND s.source IN ('official-feed','web','x','github-pr','github-release')
      AND NOT EXISTS (SELECT 1 FROM entry_figure f WHERE f.revision_id=r.id)
    ORDER BY r.rowid DESC, s.rowid`).all(cutoff, cutoff);
  const groups = new Map<string, { id: string; digest: string; records: FigureSource[] }>();
  for (const row of rows) {
    const id = String(row.id);
    const group = groups.get(id) ?? { id, digest: [row.title, row.digest].join(' '), records: [] as FigureSource[] };
    group.records.push({ source: String(row.source), url: String(row.canonical_url), payload: JSON.parse(String(row.payload_json)) });
    groups.set(id, group);
  }
  const jobs = [...groups.values()].map(({ id, digest, records }) => ({ id, digest, ...figureSources(records, digest) }))
    .filter(job => job.figures.length || job.pages.length);
  const insert = db.prepare(`INSERT INTO entry_figure (revision_id, source_url, image_url, description,
      digest, format, width, height, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(revision_id) DO NOTHING`);
  const deadline = AbortSignal.timeout(issue ? 35000 : 120000);
  const signal = () => AbortSignal.any([deadline, AbortSignal.timeout(14000)]);
  const report = { candidates: jobs.length, saved: 0, failed: 0, skipped: 0 };
  const queue = jobs.values();
  async function worker() {
    for (const { id, digest, figures, pages } of queue) {
      let failed = false;
      for (const page of pages) {
        if (deadline.aborted) break;
        try {
          const html = await read.page(page, signal());
          figures.push(...articleFigures(html, page, digest));
        } catch { failed = true; }
      }
      const seen = new Set<string>();
      let saved = false;
      for (const candidate of figures.sort((a, b) => b.score - a.score)) {
        if (deadline.aborted || seen.size >= 3) break;
        if (seen.has(candidate.image)) continue;
        seen.add(candidate.image);
        let picture;
        try { picture = await read.image(candidate.image, signal()); }
        catch { failed = true; continue; }
        const { bytes, format, width, height } = picture;
        if (width > height * 5 || height > width * 2) continue;
        const hash = createHash('sha256').update(bytes).digest('hex');
        const { changes } = insert.run(id, candidate.source, candidate.image, candidate.description,
          hash, format, width, height, bytes);
        report.saved += Number(changes);
        saved = true;
        break;
      }
      if (!saved) {
        if (failed || deadline.aborted) report.failed++;
        else report.skipped++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
  return report;
}

