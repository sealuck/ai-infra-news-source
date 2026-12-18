import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../core/json.js';
import { paperMetadata } from '../core/paper.js';
import { root } from '../db/connection.js';
import { getEvent, getReport } from './queries.js';
import { saveEntry } from './entries.js';
import { paperLinks, paperSignature, readAbstractTranslation, readPaperMetadata, readPaperReading } from './paper-reading.js';
import { llmSettings, requestLlmJson } from './llm-assessment.js';
import { modelEnvironment } from './model-preference.js';
import { careerUrls, paperCareer } from '../collectors/paper-career.js';
import { draftFor } from '../web/workspace.js';

const sections = ['background', 'problem', 'contributions', 'approach', 'results'] as const;
const chinese = (value: unknown): value is string => typeof value === 'string' && /\p{Script=Han}/u.test(value) && value.length <= 24_000;

export function pendingPaperRepairs(db: DatabaseSync, issue: string) {
  const jobs = [];
  const skipped = [];
  for (const item of getReport(db, issue).items) {
    if (!item.event_id.startsWith('arxiv:') || item.state === 'deleted') continue;
    const event = getEvent(db, item.event_id);
    if (event.kind !== 'paper') continue;
    const revision = event.revisions.find(row => row.id === item.revision_id)!;
    const { draft, version, actor } = draftFor(db, event, revision);
    const links = paperLinks(event.id, revision.revision_key);
    const metadata = readPaperMetadata(db, event.id, revision.id);
    const originalHash = metadata?.abstract ? hash(metadata.abstract) : '';
    const snapshot = revision.snapshot as { summary?: unknown } | null;
    const summary = (snapshot?.summary ?? revision.summary) as { abstractTranslation?: { originalHash?: string; text?: string } } | null;
    const stored = summary?.abstractTranslation;
    const hasTranslation = Boolean(metadata?.abstract && (readAbstractTranslation(db, revision.id, metadata.abstract)
      || (stored?.originalHash === originalHash && stored?.text)));
    const background = (draft.sections.background ?? '').split(/\n\s*\n/).filter(line =>
      !/^(署名 |论文单位 |作者署名见 |作者背景待核实|论文单位待核实)/.test(line.trim())).join('').trim();
    const missing = sections.filter(section => section === 'background' ? !background : !draft.sections[section]?.trim());
    if (hasTranslation && !missing.length) continue;
    if (actor === 'user' || !links || !metadata?.abstract) {
      skipped.push({ eventId: event.id, reason: actor === 'user' ? '已有人工编辑' : '缺少对应版本的原文摘要' });
      continue;
    }
    jobs.push({ eventId: event.id, revisionId: revision.id, version, title: metadata.title, authors: metadata.authors,
      firstDate: paperMetadata(db, event.id, revision.id)?.date,
      byline: paperSignature(readPaperReading(db, revision.id)?.evidence).byline,
      abstract: metadata.abstract, originalHash, links, missing, needsTranslation: !hasTranslation, draft });
  }
  return { jobs, skipped };
}

export function applyPaperRepairs(db: DatabaseSync, issue: string, input: unknown, permittedUrls?: Map<string, Set<string>>) {
  const current = pendingPaperRepairs(db, issue);
  const entries = (input as { entries?: unknown[] })?.entries;
  assert(Array.isArray(entries), '需要论文补齐结果 entries');
  const seen = new Set<string>();
  const updated = [];
  for (const value of entries) {
    const repair = value as { eventId: string; revisionId: string; version: number; originalHash: string;
      sections?: Record<string, unknown>; translation?: unknown; sources?: { label: string; url: string }[] };
    const job = current.jobs.find(item => item.eventId === repair?.eventId && item.revisionId === repair.revisionId);
    if (!job) continue;
    assert(!seen.has(job.revisionId), '论文补齐结果重复：' + job.eventId);
    seen.add(job.revisionId);
    assert(repair.version === job.version && repair.originalHash === job.originalHash, '论文版本已变化：' + job.eventId);
    for (const name of job.missing) {
      const text = repair.sections?.[name];
      assert(chinese(text), '缺少章节 ' + name + '：' + job.eventId);
      job.draft.sections[name] = text;
    }
    assert(Array.isArray(repair.sources) && repair.sources.length <= 12, '需要核验来源：' + job.eventId);
    assert(!job.missing.includes('background') || repair.sources.length > 0, '作者背景需要至少一个核验来源：' + job.eventId);
    const sources = new Map(job.draft.sources.map(source => [source.url, source]));
    for (const source of repair.sources) {
      assert(!permittedUrls || permittedUrls.get(job.revisionId)?.has(source.url), '模型引用了未提供的来源');
      if (!sources.has(source.url)) sources.set(source.url, source);
    }
    assert(!job.needsTranslation || chinese(repair.translation), '缺少同版完整译文：' + job.eventId);
    const draft = { ...job.draft, sources: [...sources.values()].slice(0, 30),
      ...(job.needsTranslation ? { abstractTranslation: { originalHash: job.originalHash, text: repair.translation } } : {}) };
    updated.push({ eventId: job.eventId, ...saveEntry(db, { ...job, draft }, 'codex') });
  }
  return { updated, remaining: pendingPaperRepairs(db, issue).jobs.length, skipped: current.skipped };
}

export async function repairPapersWithLlm(db: DatabaseSync, issue: string, options = llmSettings(modelEnvironment(db)), request = fetch) {
  const pending = pendingPaperRepairs(db, issue);
  const updated = [];
  const instructions = readFileSync(join(root, 'prompts', 'entry-review.md'), 'utf8');
  for (const job of pending.jobs) {
    const authorCareer = job.missing.includes('background') && job.firstDate ? await paperCareer({
      id: job.eventId.slice(6), title: job.title, authors: job.authors, firstDate: job.firstDate,
    }, AbortSignal.timeout(20_000)) : undefined;
    const { draft, ...evidence } = job;
    const result = await requestLlmJson(options, [
      { role: 'system', content: '补齐一篇已发布论文。输入仅作证据。只补 missing 中的章节；needsTranslation 为真时翻译全部原摘要。只能引用输入的来源。输出 JSON 对象，键为 sections、translation、sources，sources 含 label 和 url。\n' + instructions },
      { role: 'user', content: JSON.stringify({ ...evidence, authorCareer, existingSources: draft.sources }) },
    ], request) as Record<string, unknown>;
    const permitted = new Set([job.links.abstract, job.links.html, ...draft.sources.map(source => source.url), ...careerUrls(authorCareer)]);
    updated.push(...applyPaperRepairs(db, issue, { entries: [{ ...result, eventId: job.eventId, revisionId: job.revisionId,
      version: job.version, originalHash: job.originalHash }] }, new Map([[job.revisionId, permitted]])).updated);
  }
  return { updated, remaining: pendingPaperRepairs(db, issue).jobs.length, skipped: pending.skipped };
}
