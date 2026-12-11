import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readJson, hash } from '../core/json.js';
import { root } from '../db/connection.js';
import type { SourceRecord } from './publication.js';

const config = readJson(join(root, 'config', 'news-policy.json')) as {
  version: number;
  rules: { id: string; sources: string[]; pattern: string; reason: string; unlessMeasuredPerformance?: boolean }[];
  materialTitle: string;
  performanceMeasure: string;
};
export const newsPolicy = { version: config.version, hash: hash(config) };
const rules = config.rules.map(rule => ({ ...rule, match: new RegExp(rule.pattern, 'i') }));
const material = new RegExp(config.materialTitle, 'i');
const measured = new RegExp(config.performanceMeasure, 'i');

export function screenNews(record: SourceRecord) {
  const title = String(record.payload.title || record.payload.text || record.externalId).replace(/\s+/g, ' ').trim();
  const body = String(record.payload.body || record.payload.abstract || record.payload.text || '');
  const performance = /\b(?:performance|speedup|throughput|latency|faster|benchmark)\b/i.test(title + ' ' + body) && measured.test(body);
  const source = record.source.replace(/^gitcode-(?=pr$|release$)/, 'github-');
  for (const rule of rules) {
    if (rule.sources.includes(source) && rule.match.test(title) && !(rule.unlessMeasuredPerformance && performance)) {
      return { eligible: false, rule: rule.id, reason: rule.reason };
    }
  }
  if (source === 'github-pr' && !material.test(title) && !performance) {
    return { eligible: false, rule: 'no-material-signal', reason: '合入记录未体现重要功能或量化性能进展' };
  }
  return { eligible: true, rule: 'needs-assessment', reason: '通过规则预筛选，仍需语义评估和中文整理' };
}

/** Only normalize concrete item URLs; repository/profile URLs do not identify an event. */
export function eventLink(value: string): string | null {
  const url = URL.parse(value.replace(/[),.;]+$/, ''));
  if (!url || url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const path = url.pathname.replace(/\/$/, '');
  if (host === 'arxiv.org' || host === 'papers.cool') {
    const id = path.match(/\/(?:abs|html|pdf|arxiv)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/)?.[1];
    return id ? 'arxiv:' + id : null;
  }
  if (['x.com', 'twitter.com', 'fxtwitter.com'].includes(host)) {
    const id = path.match(/\/status\/(\d+)$/)?.[1];
    return id ? 'x:' + id : null;
  }
  if (host === 'github.com' && /^\/[^/]+\/[^/]+\/(?:pull\/\d+|releases\/tag\/[^/]+|commit\/[a-f\d]+)$/i.test(path)) {
    return host + path.replace(/^\/([^/]+)\/([^/]+)/, (_, owner: string, repo: string) => '/' + owner.toLowerCase() + '/' + repo.toLowerCase());
  }
  if (host === 'gitcode.com') {
    const release = /^\/([^/]+\/[^/]+)\/(?:-\/)?releases\/tag\/([^/]+)$/i.exec(path);
    if (release) return host + '/' + release[1].toLowerCase() + '/releases/tag/' + release[2];
    const merged = /^\/([^/]+\/[^/]+)\/(?:pull|merge_requests)\/(\d+)$/i.exec(path);
    if (merged) return host + '/' + merged[1].toLowerCase() + '/merge_requests/' + merged[2];
  }
  return null;
}

export function newsLinks(record: SourceRecord) {
  const text = [record.payload.text, record.payload.body, record.payload.abstract, record.payload.links].flat()
    .filter(value => typeof value === 'string').join('\n');
  return [...new Set([record.url, ...text.matchAll(/https:\/\/[^\s<>"\]]+/g)].map(value =>
    eventLink(typeof value === 'string' ? value : value[0])).filter((value): value is string => value !== null))];
}

/** Connected components over explicit evidence links. Never merges on a shared author or repository. */
export function groupNews(records: { alias: string; record: SourceRecord }[]) {
  const parent = records.map((_, index) => index);
  const find = (index: number): number => parent[index] === index ? index : (parent[index] = find(parent[index]));
  const owners = new Map<string, number>();
  records.forEach(({ record }, index) => {
    const key = eventLink(record.url);
    if (!key) return;
    const owner = owners.get(key);
    if (owner !== undefined) parent[find(index)] = find(owner);
    owners.set(key, index);
  });
  records.forEach(({ record }, index) => {
    if (!['x', 'github-release', 'gitcode-release', 'official-feed'].includes(record.source)) return;
    for (const key of newsLinks(record)) {
      const owner = owners.get(key);
      if (owner !== undefined) parent[find(index)] = find(owner);
    }
  });
  const groups = new Map<number, string[]>();
  records.forEach(({ alias }, index) => {
    const key = find(index);
    const group = groups.get(key) ?? [];
    group.push(alias);
    groups.set(key, group);
  });
  return [...groups.values()].map(aliases => aliases.sort()).sort((a, b) => a[0].localeCompare(b[0]));
}

export function assertChineseNews(title: string, digest: unknown) {
  assert(/[\u3400-\u9fff]/u.test(title), 'News title requires a Chinese explanation');
  assert(typeof digest === 'string' && /[\u3400-\u9fff]/u.test(digest), 'News requires a Chinese digest before publication');
  assert(!/<(?:details|div|script|p|br|table)\b/i.test(digest), 'News digest must be processed prose, not source HTML');
}
