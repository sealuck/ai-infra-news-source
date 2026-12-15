import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import type { SetupPaper } from '../collectors/arxiv-setup.js';
import { transaction } from '../db/connection.js';
import { validArxivCategory } from './arxiv-categories.js';

export const setupPaperId = (id: string) => id.replace(/v\d+$/, '');
const revision = (id: string) => Number(id.match(/v(\d+)$/)?.[1] ?? 0);
const supportedId = /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})$/i;

function text(value: unknown) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

export function setupPaperIndex(db: DatabaseSync) {
  const find = db.prepare(`SELECT p.* FROM setup_paper_search JOIN setup_paper_index p ON p.rowid = setup_paper_search.rowid
    WHERE setup_paper_search MATCH ? ORDER BY bm25(setup_paper_search, 4, 1), p.paper_id LIMIT 120`);
  const previous = db.prepare('SELECT metadata_json, submitted FROM setup_paper_index WHERE paper_id = ?');
  const write = db.prepare(`INSERT INTO setup_paper_index (paper_id,title,abstract,submitted,metadata_json) VALUES (?,?,?,?,?)
    ON CONFLICT(paper_id) DO UPDATE SET title=excluded.title, abstract=excluded.abstract,
      submitted=excluded.submitted, metadata_json=excluded.metadata_json`);
  return {
    search(terms: string[], context: string[] = []): SetupPaper[] {
      const variants = (values: string[]) => [...new Set(values.flatMap(term => {
        const words = term.match(/[a-z0-9]+/gi) ?? [];
        return words.length ? ['(' + words.map(word => '"' + word + '"').join(' AND ') + ')'] : [];
      }))].join(' OR ');
      const queries = variants(terms);
      const contexts = variants(context);
      if (!queries || context.length && !contexts) return [];
      // Narrow the FTS pool before LIMIT. The caller still verifies that
      // both phrases occur in the same sentence and concern the paper's work.
      return find.all(contexts ? '(' + queries + ') AND (' + contexts + ')' : queries).map(row => ({
        ...JSON.parse(String(row.metadata_json)) as Omit<SetupPaper, 'title' | 'abstract' | 'submitted'>,
        title: String(row.title), abstract: String(row.abstract), submitted: typeof row.submitted === 'string' ? row.submitted : null,
      }));
    },
    collected(): SetupPaper[] {
      return db.prepare(`SELECT external_id, revision_key, submitted_json, payload_json FROM source_record
        WHERE source = 'arxiv' AND json_type(payload_json, '$.abstract') = 'text'`).all().flatMap(row => {
        const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const submitted = row.submitted_json ? JSON.parse(String(row.submitted_json)) as { utc?: string } : {};
        const title = text(payload.title);
        const abstract = text(payload.abstract);
        const id = String(row.external_id) + String(row.revision_key);
        if (!title || !abstract || !supportedId.test(setupPaperId(id))) return [];
        return [{ id, title, abstract, submitted: submitted.utc ?? null, authors: Array.isArray(payload.authors) ? payload.authors.map(text).filter(Boolean) : [],
          categories: Array.isArray(payload.categories) ? payload.categories.filter(validArxivCategory) : [] }];
      });
    },
    save(papers: SetupPaper[]) {
      if (!papers.length) return;
      transaction(db, () => {
        for (const { title, abstract, submitted, ...metadata } of papers) {
          if (!title || !abstract) continue;
          const key = setupPaperId(metadata.id);
          const current = previous.get(key);
          if (current) {
            const prior = JSON.parse(String(current.metadata_json)) as { id: string };
            if (revision(prior.id) > revision(metadata.id)
              || (prior.id === metadata.id && current.submitted && !submitted)) continue;
          }
          write.run(key, title, abstract, submitted, JSON.stringify(metadata));
        }
      });
    },
  };
}

export async function importSetupPaperIndex(db: DatabaseSync, path: string) {
  const index = setupPaperIndex(db);
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let imported = 0;
  let skipped = 0;
  let papers: SetupPaper[] = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { id?: string; title?: string; abstract?: string; categories?: string; authors?: string;
      authors_parsed?: string[][]; versions?: { version: string; created: string }[] };
    const title = text(row.title);
    const abstract = text(row.abstract);
    if (!row.id || !supportedId.test(row.id) || !title || !abstract) { skipped++; continue; }
    const submitted = Date.parse(row.versions?.[0]?.created ?? '');
    papers.push({ id: row.id + (row.versions?.at(-1)?.version ?? ''), title, abstract,
      submitted: Number.isFinite(submitted) ? new Date(submitted).toISOString() : null,
      authors: row.authors_parsed?.map(parts => [parts[1], parts[0], parts[2]].filter(Boolean).join(' '))
        ?? text(row.authors).split(',').map(text).filter(Boolean),
      categories: text(row.categories).split(/\s+/).filter(validArxivCategory) });
    if (papers.length >= 400) {
      index.save(papers);
      imported += papers.length;
      papers = [];
    }
  }
  index.save(papers);
  return { imported: imported + papers.length, skipped };
}
