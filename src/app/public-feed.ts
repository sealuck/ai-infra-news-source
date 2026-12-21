import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { parseJson, writeJsonFile } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { displayDigest } from '../core/news-digest.js';
import { dateOnly, issueWindow, type TimeEvidence } from '../core/time.js';
import { watchCatalog } from './watch-settings.js';

export function publicSourceUrl(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || isIP(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid|chatgpt\.com)$/.test(host)) return null;
  const video = /^(?:(?:www|m)\.)?youtube\.com$/.test(host) && url.pathname === '/watch';
  const videoId = url.searchParams.get('v') ?? '';
  if (video && !/^[\w-]{11}$/.test(videoId)) return null;
  url.search = video ? '?v=' + videoId : '';
  return url.href;
}

const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const names = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((name): name is string => typeof name === 'string' && Boolean(name.trim())).map(name => name.trim()))] : [];

function sourceLabel(value: string) {
  const url = new URL(value);
  const [owner, project, category, ref, tag] = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'github.com' && owner && project) {
    const repository = owner + '/' + project;
    if (category === 'releases' && ref === 'tag' && tag) return repository + ' · ' + tag;
    if (category === 'pull' && ref) return repository + ' · PR ' + ref;
    return repository;
  }
  if (url.hostname === 'arxiv.org' && project) return 'arXiv · ' + project;
  if (['x.com', 'twitter.com'].includes(url.hostname) && owner) return 'X · @' + owner;
  return url.hostname;
}

export function publicFeed(db: DatabaseSync, from: string, through: string) {
  const start = issueWindow(dateOnly(from));
  const end = issueWindow(dateOnly(through));
  assert(start.until <= end.until, 'Invalid public edition range');
  const reports = db.prepare(`SELECT id, date(cutoff_utc, '+8 hours') AS issue FROM daily_report
    WHERE time_zone = 'Asia/Shanghai' AND cutoff_utc BETWEEN ? AND ? ORDER BY cutoff_utc DESC`).all(start.until, end.until);
  assert(reports.length, 'No published editions in the selected date range');
  const topics = new Map(db.prepare('SELECT id, label, parent_id FROM topic').all().map(row => [String(row.id), row]));
  const catalog = watchCatalog();
  const knownProjects = new Map(catalog.targets.filter(target => target.kind === 'project').map(target => [target.id, target.name]));
  const repositoryNames = new Map(catalog.identifiers.filter(item => item.namespace === 'github-repo' && knownProjects.has(item.targetId))
    .map(item => [item.value.toLowerCase(), knownProjects.get(item.targetId)!]));
  const loadProjects = db.prepare(`SELECT DISTINCT t.name FROM revision_target r
    JOIN watch_target t ON t.id = r.target_id WHERE r.revision_id = ? AND r.role = 'project' ORDER BY t.name`);
  const loadEntries = db.prepare(`SELECT r.id, r.event_id, r.title, r.summary_json, r.reason_to_read, r.published_json, e.kind,
    r.primary_topic_id, i.section FROM daily_report_item i JOIN event_revision r ON r.id = i.revision_id
    JOIN event e ON e.id = r.event_id
    WHERE i.report_id = ? ORDER BY i.rank`);
  const loadSources = db.prepare(`SELECT source, canonical_url FROM revision_evidence v JOIN source_record s ON s.id = v.source_record_id
    WHERE v.revision_id = ? ORDER BY source LIKE 'digest%', source, canonical_url`);
  return { schemaVersion: 1, editions: reports.map(report => ({ date: String(report.issue), items: loadEntries.all(report.id).map(row => {
    const summary = fields(parseJson(String(row.summary_json)));
    const background = fields(summary.background);
    const organizations = names(background.affiliations);
    const published = parseJson(String(row.published_json)) as TimeEvidence;
    const sources = new Map<string, string>();
    const projects = new Set([...(row.kind === 'paper' ? [] : names(summary.projects)),
      ...loadProjects.all(row.id).map(project => String(project.name))]);
    const repositories = new Set<string>();
    for (const source of loadSources.all(row.id)) {
      const url = publicSourceUrl(String(source.canonical_url));
      if (!url || sources.has(url)) continue;
      sources.set(url, sourceLabel(url));
      const parsed = new URL(url);
      const [owner, repository] = parsed.pathname.split('/').filter(Boolean);
      if (parsed.hostname === 'github.com' && owner && repository) repositories.add(owner + '/' + repository);
    }
    if (Array.isArray(summary.socialSources)) {
      for (const value of summary.socialSources) {
        const link = fields(value);
        const url = typeof link.url === 'string' ? publicSourceUrl(link.url) : null;
        if (url && typeof link.label === 'string' && link.label.trim()) sources.set(url, link.label);
      }
    }
    if (!projects.size) {
      const primary = /^github-(?:pr|release):([^@#]+)[@#]/i.exec(String(row.event_id))?.[1];
      for (const repo of primary ? [primary] : repositories.size === 1 && row.kind !== 'paper' ? repositories : []) {
        projects.add(repositoryNames.get(repo.toLowerCase()) ?? repo);
      }
    }
    const topicPath = [];
    for (let topic = topics.get(String(row.primary_topic_id)); topic; topic = topics.get(String(topic.parent_id))) {
      topicPath.unshift({ id: String(topic.id), label: String(topic.label) });
    }
    return { kind: String(row.kind), topic: topicPath.at(-1)?.label ?? '', topicPath, section: String(row.section),
      title: newsTitle(String(row.title), String(row.kind)),
      digest: displayDigest(typeof summary.digest === 'string' && summary.digest.trim() ? summary.digest : String(row.reason_to_read), published, String(row.kind), organizations),
      published, authors: names(background.authors), organizations, projects: [...projects],
      sources: [...sources].map(([url, label]) => ({ label, url })),
    };
  }) })) };
}

export function exportPublicFeed(db: DatabaseSync, from: string, through: string, output: string) {
  const feed = publicFeed(db, from, through);
  writeJsonFile(output, feed);
  return { output, editions: feed.editions.length, entries: feed.editions.reduce((sum, edition) => sum + edition.items.length, 0) };
}
