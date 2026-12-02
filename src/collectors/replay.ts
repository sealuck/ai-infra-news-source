import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { readJson } from '../core/json.js';
import { dateOnly, utcInstant, type TimeEvidence } from '../core/time.js';
import { root } from '../db/connection.js';

type Selector = string | { key: string; value: string };
interface Capture {
  file: string;
  select: Selector[];
  source: string;
  externalId: string;
  scope: string;
  url: string;
  timestampField: string | null;
  revisionKey?: string;
  submittedUtc?: string;
  publicDate?: string;
}
interface CoverageInput {
  source: string;
  scope: string;
  status: 'complete' | 'partial' | 'failed';
  file?: string;
  select?: Selector[];
  errorField?: string;
  cursor?: string;
}
export interface RevisionDecision {
  kind: 'new_event' | 'material_revision';
  eventId: string;
  eventKind: 'paper' | 'release' | 'technical_update';
  revisionKey: string;
  previousKey?: string;
  topicId: string;
  title: string;
  reasonToRead: string;
  evidence: string[];
  targets: { id: string; role: 'author' | 'organization' | 'project' }[];
  summary: Record<string, unknown>;
}
export type Decision = RevisionDecision | { kind: 'add_evidence'; eventId: string; evidence: string[] };
export interface ReplayIssue {
  observedAt: string;
  captures: string[];
  coverage: CoverageInput[];
  decisions: Decision[];
}
export interface Fixture {
  id: string;
  records: Record<string, Capture>;
  issues: Record<string, ReplayIssue>;
}
export interface SourceRecord {
  source: string;
  scope: string;
  externalId: string;
  revisionKey: string;
  url: string;
  published: TimeEvidence;
  submitted: TimeEvidence | null;
  payload: Record<string, unknown>;
}

const bundledFixture = 'november-2026';
export function loadFixture(name = bundledFixture): Fixture {
  const path = name === bundledFixture ? join(root, 'examples', 'fixtures', name + '.json') : resolve(name);
  const value = readJson(path) as Fixture;
  assert(value && typeof value === 'object' && typeof value.id === 'string' && /^[a-z0-9-]+$/.test(value.id), 'Invalid fixture ID');
  assert(value.issues && value.records, 'Fixture requires issues and records');
  return value;
}

function object(value: unknown): Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'Expected object in capture');
  return value as Record<string, unknown>;
}

function selected(path: string, selectors: Selector[], cache: Map<string, unknown>) {
  const fullPath = resolve(root, path);
  if (!cache.has(fullPath)) cache.set(fullPath, readJson(fullPath));
  let data = cache.get(fullPath);
  for (const selector of selectors) {
    if (typeof selector === 'string') {
      data = object(data)[selector];
    } else {
      assert(Array.isArray(data), 'Expected capture array in ' + path);
      const matches = data.filter(row => object(row)[selector.key] === selector.value);
      assert.equal(matches.length, 1, 'Expected one capture for ' + selector.value);
      data = matches[0];
    }
  }
  return object(data);
}

export function loadIssue(fixture: Fixture, issue: string) {
  assert(Object.hasOwn(fixture.issues, issue), 'Fixture has no issue ' + issue);
  const input = fixture.issues[issue];
  const cache = new Map<string, unknown>();
  const records = input.captures.map(alias => {
    assert(Object.hasOwn(fixture.records, alias), 'Unknown capture: ' + alias);
    const capture = fixture.records[alias];
    const payload = selected(capture.file, capture.select, cache);
    const url = new URL(capture.url);
    assert.equal(url.protocol, 'https:', 'Expected an HTTPS source URL');
    const published: TimeEvidence = capture.timestampField
      ? { precision: 'instant', utc: utcInstant(String(payload[capture.timestampField])) }
      : capture.publicDate
        ? { precision: 'date', calendarDate: dateOnly(capture.publicDate) }
        : { precision: 'unknown' };
    const submitted: TimeEvidence | null = capture.submittedUtc
      ? { precision: 'instant', utc: utcInstant(capture.submittedUtc) }
      : null;
    const record: SourceRecord = {
      source: capture.source, scope: capture.scope, externalId: capture.externalId,
      revisionKey: capture.revisionKey ?? '1', url: url.href, published, submitted, payload,
    };
    return { alias, record };
  });
  const coverage = input.coverage.map(entry => {
    const { source, scope, status, cursor } = entry;
    const error = entry.file && entry.errorField ? selected(entry.file, entry.select ?? [], cache)[entry.errorField] : null;
    assert(error === null || typeof error === 'string', 'Invalid capture error');
    return { source, scope, status, cursor: cursor ?? null, error };
  });
  return { observedAt: utcInstant(input.observedAt), records, coverage, decisions: input.decisions };
}
