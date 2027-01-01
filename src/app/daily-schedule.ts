import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { hash, readJson, writeJsonFile } from '../core/json.js';
import { beijingDate, issueWindow } from '../core/time.js';
import { root, transaction } from '../db/connection.js';
import { collectDaily, configuredSources, createDailyManifest, prepareDailyPublication, publishSupplement, readManifest, registerDailyCandidates,
  reviewDaily, publishDaily } from './daily.js';
import { assessDailyWithLlm } from './llm-assessment.js';
import { loadPaperInterests } from './paper-interests.js';
import { getReport } from './queries.js';
import { enrichNewsFigures } from './news-figures.js';
import { appendSupplements } from './collection-retry.js';
import { recordId, type Collection, type SourceRecord } from './publication.js';
import { newsPolicy } from './news-policy.js';

const exec = promisify(execFile);
type Schedule = { enabled?: boolean; pages?: { owner: string; from: string; archives?: boolean; labels?: boolean } };
export function scheduledIssue(now: Date) {
  const issue = beijingDate(now.toISOString());
  return now.getTime() >= Date.parse(issue + 'T13:40:00+08:00') ? issue : null;
}

type Operations = {
  collect: (issue: string, file: string) => Promise<void>;
  assess: (manifest: unknown, progressRoot: string) => Promise<unknown>;
  enrich: (issue: string) => Promise<unknown>;
  sync: (issue: string, config: NonNullable<Schedule['pages']>) => Promise<void>;
};

// Only published inputs belong here. Local edits, comments and verification
// timestamps must not trigger a push on each workbench poll.
function editionKey(db: DatabaseSync, issue: string, pages: Schedule['pages']) {
  const items = db.prepare(`
    SELECT d.rank, d.section, d.event_id, d.revision_id, r.primary_topic_id,
      coalesce(p.title,r.title) AS title, coalesce(p.summary_json,r.summary_json) AS summary,
      t.original_hash, t.translation, f.digest,
      json_extract(pr.evidence_json,'$.authorEvidence') author_evidence,
      json_extract(pr.evidence_json,'$.html.byline') html_byline,
      json_extract(pr.evidence_json,'$.pdf.affiliations') pdf_orgs
    FROM daily_report b JOIN daily_report_item d ON d.report_id=b.id
    JOIN event_revision r ON r.id=d.revision_id
    LEFT JOIN public_paper_review p ON p.revision_id=r.id
    LEFT JOIN paper_abstract_translation t ON t.revision_id=r.id
    LEFT JOIN paper_reading pr ON pr.revision_id=r.id
    LEFT JOIN entry_figure f ON f.revision_id=r.id
    WHERE b.time_zone='Asia/Shanghai' AND b.cutoff_utc=? ORDER BY d.rank, d.event_id
  `).all(issueWindow(issue).until);
  return hash({ issue, pages, items });
}

// One checkpoint per issue. On upgrade use only the latest old checkpoint,
// so an older version with the same key cannot mask a later publication.
function checkpoint(directory: string, name: 'checked' | 'synced') {
  return ['', '-1740', '-1440', '-1340'].map(suffix => join(directory,name+suffix+'.json')).find(existsSync);
}

function alreadySynced(directory: string, key: string) {
  const file = checkpoint(directory,'synced');
  if (!file) return false;
  try { return (readJson(file) as {editionKey?: string})?.editionKey === key; }
  catch { return false; }
}

function pendingBatch(db: DatabaseSync, issue: string, subset?: Set<string>) {
  if (!db.prepare('SELECT 1 FROM collection_supplement WHERE issue=? LIMIT 1').get(issue)) return;
  const batch: { records: SourceRecord[]; coverage: Collection['coverage'] } = { records: [], coverage: [] };
  const sources = configuredSources(db);
  if (!appendSupplements(db, issue, sources, batch, true)) return;
  if (subset) batch.records = batch.records.filter(r => subset.has(recordId(r)));
  const key = hash([batch.records, newsPolicy.hash, sources.paperTracking?.interests]);
  return { batch, key };
}

export async function dailyTick(db: DatabaseSync, directory: string, now: Date, config: Schedule, ops: Operations) {
  const issue = scheduledIssue(now);
  if (!issue) return 'waiting';
  const { until } = issueWindow(issue);
  const latest = () => String(db.prepare("SELECT MAX(cutoff_utc) cutoff FROM daily_report WHERE time_zone='Asia/Shanghai'").get()?.cutoff ?? '');
  const file = (name: string) => join(directory,issue,name+'.json');
  if (latest() > until) return 'newer';
  async function assess(value: unknown, name: string) {
    const audit = file('review-' + name);
    const target = file('assessment-' + name);
    if (existsSync(target)) {
      try {
        const saved = readJson(target);
        prepareDailyPublication(db, value, saved);
        return saved;
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof assert.AssertionError)) throw error;
        console.warn('旧评审未通过当前规则校验，使用原采集清单重新评审。');
      }
    }
    writeJsonFile(audit,reviewDaily(value,null,undefined,loadPaperInterests(db)));
    const result = await ops.assess(value,target + '.progress');
    writeJsonFile(target,result);
    return result;
  }

  const first = file('manifest');
  if (latest() < until && !checkpoint(join(directory,issue),'checked')) {
    if (!existsSync(first)) await ops.collect(issue, first);
    const initial = readJson(first);
    const snapshot = readManifest(initial);
    assert.equal(snapshot.window.issue,issue);
    const reviewed = db.prepare('SELECT unselected FROM edition_coverage WHERE manifest_hash=?').get(snapshot.manifestHash);
    if (!reviewed) registerDailyCandidates(db,initial);
    if (!reviewed?.unselected) {
      const decision = await assess(initial,'initial');
      const result = transaction(db, () => latest() >= until ? null : publishDaily(db,initial,decision));
      if (result?.issues.length) await ops.enrich(issue).catch(() => console.warn('日报已保存，配图暂未完成。'));
    }
    writeJsonFile(file('checked'),{at:now.toISOString()});
  }

  // New evidence can create the first edition or extend it. Only review the pending batch.
  const pending = pendingBatch(db,issue);
  if (pending) {
    let recoveryOf: string | undefined;
    if (latest() < until) {
      const initial = readManifest(readJson(first));
      assert.equal(initial.window.issue,issue);
      if (!db.prepare('SELECT 1 FROM edition_coverage WHERE issue_date=? AND manifest_hash=? AND unselected=1')
        .get(issue,initial.manifestHash)) return 'no-edition';
      recoveryOf = initial.manifestHash;
    }
    const name = recoveryOf ? 'recovery-' + hash([recoveryOf,pending.key]) : 'supplement-' + pending.key;
    const source = file(name);
    if (!existsSync(source)) writeJsonFile(source,createDailyManifest(issueWindow(issue),pending.batch,recoveryOf));
    const value = readJson(source);
    const snapshot = readManifest(value);
    assert.equal(snapshot.window.issue,issue);
    assert.equal(snapshot.recoveryOf,recoveryOf);
    const decision = await assess(value,name);
    // An arrival during review stays queued. A disabled subscription invalidates this batch.
    const reviewed = new Set(snapshot.collection.records.map(item => item.alias));
    const result = transaction(db, () => {
      if (pendingBatch(db,issue,reviewed)?.key !== pending.key) return;
      if (recoveryOf) return latest() < until ? publishDaily(db,value,decision) : undefined;
      return publishSupplement(db,value,decision);
    });
    if (result?.linked) await ops.enrich(issue).catch(() => console.warn('补充条目已保存，配图暂未完成。'));
  }
  if (latest() !== until) return 'no-edition';
  const report = getReport(db, issue);
  assert(report.items.length);
  if (!config.pages) return 'local';
  const key = editionKey(db, issue, config.pages);
  if (!alreadySynced(join(directory,issue), key)) {
    await ops.sync(issue,config.pages);
    assert.equal(editionKey(db, issue, config.pages), key, '同步期间日报已更新，需要重新同步');
    writeJsonFile(file('synced'),{at:now.toISOString(),count:report.items.length,editionKey:key});
  }
  return 'synced';
}

// A separate SQLite lock is released by the OS on crash. Never hold a write
// transaction on the workbench database during collection or model calls.
export async function runScheduledDaily(db: DatabaseSync, retry: (message?: string) => void) {
  const path = db.location();
  assert(path);
  const configFile = path + '.schedule.json';
  const config = (existsSync(configFile) ? readJson(configFile) : {}) as Schedule;
  const lock = new DatabaseSync(path+'.schedule.lock');
  try {
    try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
    catch (e) { if (e instanceof Error && 'errcode' in e && e.errcode===5) return 'busy'; throw e; }
    return await dailyTick(db,path+'.editions',new Date(),config,{
      async collect(issue,file) {
        const sources = configuredSources(db);
        const result = await collectDaily(issue,file,sources.paperTracking?.interests.retrieval.pageSize ?? 50,sources,db);
        retry(result.retry);
      },
      async assess(manifest, progressRoot) {
        return (await assessDailyWithLlm(db,manifest,undefined,undefined,progressRoot)).assessment;
      },
      enrich: issue => enrichNewsFigures(db,issue),
      async sync(issue,settings) {
        await exec(process.execPath,[join(root,'scripts','publish-pages.mjs'),path,issue,JSON.stringify(settings)],
          {cwd:root,windowsHide:true,timeout:540000});
      },
    });
  } finally { lock.close(); }
}

async function launchDaily(cli: string, path: string) {
  const {stdout} = await exec(process.execPath,['--env-file-if-exists=.env',cli,'schedule-daily','--db',path],
    {cwd:root,windowsHide:true,timeout:3600000});
  return (JSON.parse(stdout) as {status: string}).status;
}

// A review can take minutes. Wait for another process to release its lock
// without repeatedly starting a CLI process or holding the news database.
function scheduleBusy(path: string) {
  const lock = new DatabaseSync(path + '.schedule.lock', { readOnly: true });
  try {
    lock.exec('PRAGMA busy_timeout=0; SELECT count(*) FROM sqlite_schema');
    return false;
  } catch (error) {
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) return true;
    throw error;
  } finally { lock.close(); }
}

// Both the workbench and detached retry worker deliver events here. The
// SQLite lock in runScheduledDaily serializes events across processes.
export function startDailySchedule(db: DatabaseSync, cli: string,
  { retryOnly = false, launch = launchDaily } = {}) {
  const path = db.location() ?? '';
  if (!path) return;
  const file = path + '.schedule.json';
  let running: Promise<void> | undefined;
  let stopped = false, retryAt = 0;
  let requested: string | undefined;

  async function drain(issue: string, event: boolean) {
    while (!stopped && scheduledIssue(new Date()) === issue && existsSync(file)) {
      const config = readJson(file) as Schedule;
      if (config.enabled !== true) return;
      const directory = join(path+'.editions',issue);
      const latest = db.prepare("SELECT MAX(cutoff_utc) cutoff FROM daily_report WHERE time_zone='Asia/Shanghai'").get()?.cutoff;
      const {until} = issueWindow(issue);
      if (typeof latest === 'string' && latest > until) return;
      const pending = pendingBatch(db,issue);
      if (!pending) {
        if (event || retryOnly) return;
        if (latest === until) {
          if (!config.pages || alreadySynced(directory,editionKey(db,issue,config.pages))) return;
        } else if (checkpoint(directory,'checked')) return;
      } else if (retryOnly && latest !== until && !existsSync(join(directory,'manifest.json'))) {
        // A standalone manual collection must not start a new scheduled collection.
        return;
      }

      requested = undefined;
      const status = await launch(cli,path);
      if (stopped) return;
      if (status === 'busy') {
        // A different process may have taken its snapshot before this arrival.
        if (!pending && !requested) return;
        do { await sleep(1000); }
        while (!stopped && scheduledIssue(new Date()) === issue && scheduleBusy(path));
      } else {
        retryAt = 0;
        // Recheck after long model calls, including deliveries by another worker.
        const next = pendingBatch(db,issue);
        if (!next || next.key === pending?.key) return;
      }
      event = true;
    }
  }

  function check(delivery?: string) {
    const issue = scheduledIssue(new Date());
    if (stopped || !issue || (delivery && delivery !== issue)) return;
    if (running) {
      if (delivery) requested = delivery;
      return;
    }
    if (!delivery && Date.now() < retryAt) return;
    // Mark the dispatcher busy before any work can emit another notification.
    running = Promise.resolve().then(() => drain(issue,!!delivery)).catch(() => {
      retryAt = Date.now() + 10*60000;
      console.warn('日报任务未完成，已保留进度。');
    }).finally(() => {
      running = undefined;
      const followUp = requested;
      requested = undefined;
      if (followUp) check(followUp);
    });
  }

  // The clock starts collection and repairs missed events after a restart.
  // A successful delivery calls check directly, even between timer ticks.
  if (!retryOnly) check();
  const timer = retryOnly ? undefined : setInterval(check,60000).unref();
  return {
    onSupplement: (issue: string) => check(issue),
    async idle() { while (running) await running; },
    stop() { stopped = true; clearInterval(timer); },
  };
}
