import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { seedDatabase } from '../app/config.js';
import { setupPageTitle } from '../app/collection-setup.js';
import { importSetupPaperIndex } from '../app/setup-paper-index.js';
import { collectPapers, configuredCategories, getManifest, publishPapers } from '../app/live.js';
import { exportArchive } from '../app/export.js';
import { exportPublicFeed } from '../app/public-feed.js';
import { enrichNewsFigures } from '../app/news-figures.js';
import { publicSnapshot } from '../app/public-snapshot.js';
import { assessDailyWithLlm, editorialEvidence, llmBackend, llmSettings } from '../app/llm-assessment.js';
import { modelEnvironment } from '../app/model-preference.js';
import { importDigests } from '../app/import-digests.js';
import { collectDaily, configuredSources, dailyCollectionConfig, publishDaily, readDailyCollectionConfig, readManifest, registerDailyCandidates, reviewDaily, verifyDailyReleases } from '../app/daily.js';
import { previewKimi, readKimiPreview } from '../app/kimi-preview.js';
import { enrichPaperReadings, paperLinks, paperVerificationStatus, readPaperMetadata, readPaperReading, saveAbstractTranslation, startPaperReadingWorker } from '../app/paper-reading.js';
import { listComments, listLabels, readEntryEdit, saveEntry } from '../app/entries.js';
import { hash, readJson, writeJsonFile } from '../core/json.js';
import { workbenchLocation } from '../core/workbench-location.js';
import { createReviewServer } from '../web/server.js';
import { getEvent, getReport, historyFilters, historyMonths, listItems, listTopics } from '../app/queries.js';
import { replay } from '../app/replay.js';
import { decide, isReviewAction } from '../app/review.js';
import { loadFixture } from '../collectors/replay.js';
import { openDatabase, root } from '../db/connection.js';
import { monthlyAwards } from '../app/award-updates.js';
import { refreshInstitutions } from '../app/paper-credits.js';
import { loadPaperInterests } from '../app/paper-interests.js';
import { enqueueMissingWatchOrcids } from '../app/watch-enrichment.js';
import { pendingPaperRepairs, applyPaperRepairs, repairPapersWithLlm } from '../app/paper-repair.js';
import { prepareProjectAction } from '../app/project-actions.js';
import { runProjectAgent } from '../app/project-agent.js';

const [command, ...args] = process.argv.slice(2);
const commands = ['init', 'workbench-location', 'replay', 'import-digests', 'import-arxiv-metadata', 'report', 'show', 'topics', 'inbox', 'history', 'archive', 'search', 'edit-entry', 'review', 'collect', 'manifest', 'publish', 'collect-daily', 'export-collection-config', 'register-daily', 'review-daily', 'evidence-daily', 'verify-release-daily', 'assess-daily', 'publish-daily', 'repair-paper-reviews', 'enrich-papers', 'enrich-figures', 'translate-abstract', 'kimi-preview', 'serve', 'serve-public-preview', 'export', 'export-public', 'model-backend', 'project-action'];
const optionNames = ['db', 'fixture', 'issue', 'event', 'topic', 'from', 'through', 'months', 'organization',
  'author', 'project', 'keyword', 'item', 'action', 'version', 'request', 'note', 'assessment', 'limit', 'port', 'host', 'output', 'file', 'revision', 'collection-config'] as const;

async function main() {
  if (!command || command === '--help') {
    process.stdout.write('news ' + commands.join(' | ') + '\nSee README.md for examples.\n');
    return;
  }
  assert(commands.includes(command), 'Unknown news command: ' + command);
  const singleOptions = Object.fromEntries(
    optionNames.map(name => [name, { type: 'string' }]),
  ) as Record<typeof optionNames[number], { type: 'string' }>;
  const { values } = parseArgs({
    args: command === 'export' && args[0] === 'archive' ? args.slice(1) : args,
    options: {
      ...singleOptions,
      apply: { type: 'boolean' },
      status: { type: 'boolean' },
      'project-dev': { type: 'boolean' },
      setup: { type: 'boolean' },
      label: { type: 'string', multiple: true },
      paper: { type: 'string', multiple: true },
      category: { type: 'string', multiple: true },
      'only-papers': { type: 'boolean' },
      'author-search': { type: 'string', multiple: true },
      'release': { type: 'string', multiple: true },
      'alias': { type: 'string', multiple: true },
      'index-only': { type: 'boolean' },
    },
    strict: true,
  });
  const option = (name: typeof optionNames[number]) => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };
  const required = (name: typeof optionNames[number]) => {
    const value = option(name);
    assert(value, 'Missing --' + name);
    return value;
  };
  if (command === 'project-action') {
    const action = required('action');
    const input = readJson(resolve(required('file')));
    const db = new DatabaseSync(resolve(required('db')), { readOnly: !values.apply });
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    try {
      const change = await prepareProjectAction(db, action, input);
      process.stdout.write(JSON.stringify({ title: change.title, details: change.details,
        ...(values.apply ? { appliedUrl: change.confirm() } : {}) }, null, 2) + '\n');
    } finally { db.close(); }
    return;
  }
  const requestedPath = option('db');
  const explicitDatabase = requestedPath && requestedPath !== ':memory:' ? resolve(requestedPath) : requestedPath;
  const workbench = () => workbenchLocation(root, { db: explicitDatabase, port: option('port') });
  if (values.status) {
    assert(command === 'enrich-papers', '--status is only supported by enrich-papers');
    const db = new DatabaseSync(workbench().database, { readOnly: true });
    try {
      process.stdout.write(JSON.stringify(paperVerificationStatus(db, option('issue')), null, 2) + '\n');
    } finally { db.close(); }
    return;
  }
  if (command === 'workbench-location') {
    const location = workbench();
    process.stdout.write(JSON.stringify({ ...location, port: location.port ?? 4317 }) + '\n');
    return;
  }
  if (command === 'model-backend') {
    const env = modelEnvironment(workbench().database);
    const backend = llmBackend(env);
    if (backend !== 'codex') llmSettings(env);
    process.stdout.write(backend + '\n');
    return;
  }
  if (command === 'serve-public-preview') {
    const port = Number(option('port') ?? 4330);
    assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid port');
    const snapshot = publicSnapshot(workbench().database, required('from'), required('through'));
    try {
      const server = createReviewServer(snapshot, port, { readOnly: true });
      await new Promise<void>((finish, fail) => {
        server.once('error', fail);
        server.once('close', finish);
        server.listen(port, '127.0.0.1', () => process.stdout.write('Public preview: http://127.0.0.1:' + port + '/inbox\n'));
      });
    } finally {
      snapshot.close();
    }
    return;
  }
  if (command === 'export-collection-config') {
    const issue = required('issue');
    const output = resolve(required('output'));
    const db = new DatabaseSync(workbench().database, { readOnly: true });
    try {
      db.exec('BEGIN');
      const config = dailyCollectionConfig(issue, db);
      writeJsonFile(output, config);
      process.stdout.write(JSON.stringify({ output, issue, configHash: config.configHash }) + '\n');
    } finally { db.close(); }
    return;
  }
  if (command === 'collect-daily') {
    const issue = required('issue');
    const output = resolve(option('output') ?? join(root, 'outputs', 'daily-manifest-' + issue + '.json'));
    const configFile = option('collection-config');
    assert(!configFile || (requestedPath === undefined && !values.release?.length && !option('limit')), 'Collection snapshots cannot be combined with --db, --release or --limit');
    const snapshot = configFile ? readDailyCollectionConfig(issue, readJson(resolve(configFile))) : undefined;
    const database = snapshot ? undefined : workbench().database;
    const db = database && existsSync(database) ? openDatabase(database) : undefined;
    let sources;
    try { sources = snapshot?.sources ?? configuredSources(db); }
    finally { db?.close(); }
    sources.releaseUrls = values.release;
    const result = await collectDaily(issue, output, Number(option('limit') ?? sources.paperTracking?.interests.retrieval.pageSize ?? 50), sources);
    if (database) {
      const candidateDb = openDatabase(database);
      try { registerDailyCandidates(candidateDb, readJson(output)); } finally { candidateDb.close(); }
    }
    process.stdout.write(JSON.stringify({ ...result, ...(snapshot && { configHash: snapshot.configHash }) }, null, 2) + '\n');
    return;
  }
  if (command === 'review-daily') {
    const collectionDatabase = workbench().database;
    const db = existsSync(collectionDatabase) ? openDatabase(collectionDatabase) : undefined;
    let review;
    const limit = option('limit');
    try { review = reviewDaily(readJson(resolve(required('file'))), limit === undefined ? null : Number(limit), option('project'), loadPaperInterests(db)); }
    finally { db?.close(); }
    const output = option('output');
    if (output) {
      const destination = resolve(output);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, JSON.stringify(review, null, 2) + '\n', 'utf8');
      process.stdout.write(JSON.stringify({ output: destination, policy: review.policy, paperPolicy: { hash: review.paperPolicy.hash, topicRoots: review.paperPolicy.topicRoots },
        filtered: review.filtered.length, eligible: Object.values(review.sources).reduce((sum, source) => sum + source.total, 0) }, null, 2) + '\n');
    } else if (values['index-only']) {
      const { window, sources, gaps, notices, manifestHash, policy, paperPolicy } = review;
      const visible = new Set(Object.values(sources).flatMap(source => source.candidates.map(item => item.alias)));
      const eventGroups = review.eventGroups.filter(group => group.length > 1 && group.some(alias => visible.has(alias)));
      process.stdout.write(JSON.stringify({ window, manifestHash, policyHash: policy.hash, paperPolicyHash: paperPolicy.hash,
        sources, eventGroups, notices, gaps: gaps.map(({ source, scope, status }) => ({ source, scope, status })) }, null, 2) + '\n');
    } else process.stdout.write(JSON.stringify(review, null, 2) + '\n');
    return;
  }
  if (command === 'evidence-daily') {
    const aliases = [...new Set(values.alias ?? [])];
    assert(aliases.length && aliases.length <= 24, 'Pass 1–24 --alias values');
    const { collection } = readManifest(readJson(resolve(required('file'))));
    const byAlias = new Map(collection.records.map(item => [item.alias, item.record]));
    const evidence = aliases.map(alias => {
      const record = byAlias.get(alias);
      assert(record, 'Unknown evidence alias: ' + alias);
      return editorialEvidence(alias, record);
    });
    process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
    return;
  }
  if (command === 'verify-release-daily') {
    const file = resolve(required('file'));
    const output = resolve(required('output'));
    assert(output !== file && !existsSync(output), 'Choose a new evidence manifest output path');
    const { manifest, ...result } = await verifyDailyReleases(readJson(file), values.release ?? []);
    writeJsonFile(output, manifest);
    process.stdout.write(JSON.stringify({ output, ...result }, null, 2) + '\n');
    return;
  }
  const fixture = command === 'replay' ? loadFixture(option('fixture')) : undefined;
  const dbPath = fixture ? explicitDatabase ?? join(root, 'var', 'replay', fixture.id + '.sqlite') : workbench().database;
  const db = openDatabase(dbPath);
  const itemFilters = {
    topic: option('topic'), from: option('from'), through: option('through'),
    organization: option('organization'), author: option('author'), project: option('project'),
    keyword: option('keyword'), labels: values.label,
    onlyPapers: values['only-papers'],
  };
  try {
    let result: unknown;
    switch (command) {
      case 'import-arxiv-metadata':
        result = await importSetupPaperIndex(db, resolve(required('file'))); break;
      case 'export':
        assert(args[0] === 'archive', 'Expected export archive --output <directory>');
        result = exportArchive(db, required('output')); break;
      case 'export-public': {
        const issue = option('issue');
        assert(!issue || !(option('from') || option('through')), 'Use --issue or both --from and --through');
        result = exportPublicFeed(db, issue ?? required('from'), issue ?? required('through'), resolve(required('output')));
        break;
      }
      case 'assess-daily': {
        const output = resolve(required('output'));
        const { assessment, eligible, sent, detailed } = await assessDailyWithLlm(db, readJson(resolve(required('file'))));
        writeJsonFile(output, assessment);
        result = { output, eligible, sent, detailed, selected: assessment.entries.length };
        break;
      }
      case 'repair-paper-reviews': {
        const issue = required('issue');
        const output = option('output');
        const input = option('file');
        assert(!(output && input), 'Use either --output for a plan or --file to apply');
        if (output) {
          const plan = pendingPaperRepairs(db, issue);
          writeJsonFile(resolve(output), plan);
          result = { output, pending: plan.jobs.length, skipped: plan.skipped };
        } else {
          const repaired = input ? applyPaperRepairs(db, issue, readJson(resolve(input))) : await repairPapersWithLlm(db, issue);
          assert(repaired.remaining === 0, '仍有 ' + repaired.remaining + ' 篇论文需要补齐');
          result = repaired;
        }
        break;
      }
      case 'collect': {
        const papers = values.paper ?? [];
        const authors = values['author-search'] ?? [];
        const categories = values.category ?? (papers.length || authors.length ? [] : configuredCategories(db));
        result = await collectPapers(db, required('issue'), { papers, authors, categories, limit: Number(option('limit') ?? 8) });
        break;
      }
      case 'manifest':
        result = getManifest(db, required('issue')); break;
      case 'register-daily':
        result = registerDailyCandidates(db, readJson(resolve(required('file')))); break;
      case 'publish-daily': {
        const published = publishDaily(db, readJson(resolve(required('file'))), readJson(resolve(required('assessment'))));
        result = published;
        // Optional work after commit. An unavailable blog must not undo a published edition.
        for (const issue of published.issues) {
          try { result = { ...published, figures: await enrichNewsFigures(db, issue) }; }
          catch { process.stderr.write('本期已入库，配图未完成，可用 enrich-figures --issue ' + issue + ' 重试。\n'); }
        }
        break;
      }
      case 'enrich-figures':
        result = await enrichNewsFigures(db, option('issue')); break;
      case 'publish':
        result = publishPapers(db, required('issue'), readJson(resolve(required('assessment')))); break;
      case 'translate-abstract':
        result = saveAbstractTranslation(db, required('event'), required('revision'), readFileSync(resolve(required('file')), 'utf8')); break;
      case 'enrich-papers':
        result = await enrichPaperReadings(db, undefined, undefined, option('issue')); break;
      case 'kimi-preview': {
        assert(values.paper?.length === 1, 'Expected --paper <versioned arXiv ID>');
        result = await previewKimi(db, values.paper[0]); break;
      }
      case 'serve': {
        const host = option('host') ?? '127.0.0.1';
        const port = workbench().port ?? 4317;
        assert(host === '127.0.0.1', 'The review server listens on 127.0.0.1');
        assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid port');
        seedDatabase(db);
        enqueueMissingWatchOrcids(db);
        const development = values['project-dev'] === true;
        if (development) (await import('../app/project-sandbox.js')).checkProjectSandbox();
        const server = createReviewServer(db, port, { projectAgent: (task, run) => runProjectAgent(task, db, { ...run, development }) });
        let stopReading: (() => Promise<void>) | undefined;
        try {
          await new Promise<void>((finish, fail) => {
            server.once('error', fail);
            server.once('close', finish);
            server.listen(port, host, () => {
              stopReading = startPaperReadingWorker(db);
              void monthlyAwards(root).then(result => {
                if (result === 'updated') refreshInstitutions();
              }).catch(() => console.warn('未能检查公共奖项库，继续使用本地数据。'));
              process.stdout.write('Review: http://' + host + ':' + port + '/inbox\n');
              if (values.setup) process.stdout.write(setupPageTitle + ' http://' + host + ':' + port + '/configure?tab=setup\n');
            });
          });
        } finally {
          await stopReading?.();
        }
        return;
      }
      case 'init':
        seedDatabase(db); result = { database: dbPath }; break;
      case 'replay':
        assert(fixture);
        result = replay(db, fixture, required('issue')); break;
      case 'import-digests':
        result = importDigests(db, readJson(resolve(required('file')))); break;
      case 'report':
        result = getReport(db, required('issue')); break;
      case 'show': {
        const event = getEvent(db, required('event'));
        result = { ...event, labels: listLabels(db, event.id), revisions: event.revisions.map(revision => {
          const editorial = readEntryEdit(db, revision.id);
          const links = paperLinks(event.id, revision.revision_key);
          const metadata = links && readPaperMetadata(db, event.id, revision.id);
          return { ...revision, editorVersion: editorial?.version ?? 0, editorial, paperReading: readPaperReading(db, revision.id),
            ...(metadata?.abstract ? { originalAbstract: metadata.abstract, originalAbstractHash: hash(metadata.abstract) } : {}),
            ...(links ? { kimiPreview: readKimiPreview(db, links.key) } : {}),
            comments: listComments(db, revision.id) };
        }) };
        break;
      }
      case 'search': {
        const limit = Number(option('limit') ?? 25);
        assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200, 'Search limit must be between 1 and 200');
        const matches = (['pending', 'archived'] as const).flatMap(state => listItems(db, state, itemFilters)
          .map(row => ({ eventId: row.event_id, state, title: row.title, topic: row.topic_id, labels: row.labels,
            relevance: row.score, context: row.reason_to_read, detailPath: '/events/' + encodeURIComponent(row.event_id) })));
        result = matches.sort((a, b) => b.relevance - a.relevance).slice(0, limit);
        break;
      }
      case 'edit-entry': {
        const event = getEvent(db, required('event'));
        const revision = option('revision') ?? event.revisions.at(-1)?.id;
        assert(revision, 'Event has no revision');
        const version = required('version');
        assert.match(version, /^\d+$/, 'Expected an integer editor version');
        result = saveEntry(db, { eventId: event.id, revisionId: revision, version: Number(version),
          draft: readJson(resolve(required('file'))) }, 'codex');
        break;
      }
      case 'topics':
        result = listTopics(db); break;
      case 'inbox':
        result = listItems(db, 'current', itemFilters); break;
      case 'history':
        result = listItems(db, 'history', historyFilters(itemFilters, historyMonths(option('months')))); break;
      case 'archive':
        result = listItems(db, 'archived', itemFilters); break;
      case 'review': {
        const action = required('action');
        assert(isReviewAction(action), 'Expected --action archive, restore or delete');
        const version = required('version');
        assert.match(version, /^\d+$/, 'Expected an integer review version');
        result = decide(db, { itemId: required('item'), action,
          expectedVersion: Number(version), requestId: required('request'), note: option('note') });
        break;
      }
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
