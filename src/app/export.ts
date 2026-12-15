import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseJson } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { effectiveDate, type TimeEvidence } from '../core/time.js';
import { listTopics } from './queries.js';

interface Snapshot {
  eventId: string;
  title: string;
  topicId: string;
  firstPublished: TimeEvidence;
  summary: Record<string, unknown>;
  reasonToRead: string;
  evidence: { url: string; source: string }[];
  note: string;
}

function text(value: unknown) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function summaryMd(s: Snapshot) {
  const background = s.summary.background as { affiliations?: string[]; authors?: string[]; verified?: unknown[] } | undefined;
  const contributions = Array.isArray(s.summary.contributions) ? s.summary.contributions.map(text) : [];
  const results = Array.isArray(s.summary.results) ? (s.summary.results as { result?: string; conditions?: string }[])
    .map(row => [text(row.result), text(row.conditions)].filter(Boolean).join(' · ')).filter(Boolean) : [];

  const blocks: string[] = [];
  if (background) {
    blocks.push('### 作者与研究背景\n\n' + [
      background.affiliations?.length ? '单位 ' + background.affiliations.map(text).join('、') : '',
      background.authors?.length ? '作者 ' + background.authors.map(text).join('、') : '',
      ...(background.verified ?? []).map(entry => {
        const author = entry as { name?: string; organization?: string; works?: { title?: string; role?: string }[] };
        return [text(author.name), text(author.organization), ...(author.works ?? []).map(work => text(work.title) + '（' + text(work.role) + '）')].filter(Boolean).join(' · ');
      }),
    ].filter(Boolean).join('\n\n'));
  }
  const paragraph = (heading: string, value: unknown) => {
    if (text(value)) blocks.push('### ' + heading + '\n\n' + text(value));
  };
  paragraph('问题', s.summary.problem);
  if (typeof s.summary.digest === 'string' && s.summary.digest.trim()) {
    blocks.push('### 原日报内容\n\n' + s.summary.digest.trim());
  }
  if (contributions.length) blocks.push('### 贡献\n\n' + contributions.map(v => '- ' + v).join('\n'));
  if (results.length) blocks.push('### 结果\n\n' + results.map(v => '- ' + v).join('\n'));
  paragraph('方案', s.summary.approach ?? s.summary.change);
  paragraph('版本变化', s.summary.versionDelta);
  paragraph('审核备注', s.note);
  const sources = s.evidence.map(record => '- [' + text(record.source) + '](<' + new URL(record.url).href + '>)');
  if (sources.length) blocks.push('### 出处\n\n' + sources.join('\n'));
  return blocks.join('\n\n');
}

export function exportArchive(db: DatabaseSync, output: string) {
  const rows = db.prepare(
    'SELECT e.event_id, e.revision_key, a.archive_date, a.snapshot_json ' +
    'FROM archive_entry a JOIN review_item i ON a.review_item_id = i.id ' +
    "JOIN event_revision e ON i.revision_id = e.id WHERE i.state = 'archived' ORDER BY a.archived_at_utc, e.revision_key",
  ).all();
  const topics = new Map(listTopics(db, true).map(row => [String(row.id), row.parent_id ? String(row.parent_id) : null]));
  function rootTopic(id: string): string {
    const parent = topics.get(id);
    return parent ? rootTopic(parent) : id;
  }
  const grouped = new Map<string, { first: Snapshot; date: string; versions: string[] }>();
  for (const row of rows) {
    const snapshot = parseJson(String(row.snapshot_json)) as Snapshot;
    const id = String(row.event_id);
    let entry = grouped.get(id);
    if (!entry) {
      entry = { first: snapshot, date: effectiveDate(snapshot.firstPublished) ?? String(row.archive_date), versions: [] };
      grouped.set(id, entry);
    }
    entry.versions.push('## ' + text(row.revision_key) + '\n\n' + summaryMd(snapshot));
  }

  const written: string[] = [];
  for (const [eventId, entry] of grouped) {
    const topic = rootTopic(entry.first.topicId);
    assert(/^[a-z0-9-]+$/i.test(topic), 'Invalid export topic segment');
    const [year, month] = entry.date.split('-');
    assert(/^\d{4}$/.test(year) && /^\d{2}$/.test(month), 'Invalid archive date');
    const path = join(resolve(output), 'archive', topic, year, month, encodeURIComponent(eventId) + '.md');
    mkdirSync(dirname(path), { recursive: true });
    const dateLabel = entry.first.firstPublished.precision === 'unknown' ? '归档日期' : '首次公开日期';
    const markdown = '# ' + newsTitle(text(entry.first.title)) + '\n\n' + dateLabel + ' ' + entry.date + '\n\n'
      + text(entry.first.reasonToRead) + '\n\n' + entry.versions.join('\n\n') + '\n';
    const temporary = path + '.' + process.pid + '.tmp';
    writeFileSync(temporary, markdown, 'utf8');
    renameSync(temporary, path);
    written.push(path);
  }
  return { exportedEvents: written.length, files: written };
}
