import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { hash, readJson, writeJsonFile } from '../core/json.js';
import { beijingDate, issueWindow } from '../core/time.js';
import { root, transaction } from '../db/connection.js';
import { collectDaily, configuredSources, readManifest, recoverDaily, registerDailyCandidates,
  reviewDaily, publishDaily } from './daily.js';
import { assessDailyWithLlm } from './llm-assessment.js';
import { loadPaperInterests } from './paper-interests.js';
import { getReport } from './queries.js';
import { enrichNewsFigures } from './news-figures.js';

const exec = promisify(execFile);
type Schedule = { enabled?: boolean; pages?: { owner: string; from: string; archives?: boolean; labels?: boolean } };
export function scheduleSlot(now: Date) {
  const issue = beijingDate(now.toISOString());
  const minutes = Math.floor((now.getTime() - Date.parse(issue + 'T00:00:00+08:00')) / 60000);
  const slot = minutes >= 1060 ? '1740' : minutes >= 880 ? '1440' : minutes >= 820 ? '1340' : null;
  return { issue, slot };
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
      t.original_hash, t.translation, f.digest
    FROM daily_report b JOIN daily_report_item d ON d.report_id=b.id
    JOIN event_revision r ON r.id=d.revision_id
    LEFT JOIN public_paper_review p ON p.revision_id=r.id
    LEFT JOIN paper_abstract_translation t ON t.revision_id=r.id
    LEFT JOIN entry_figure f ON f.revision_id=r.id
    WHERE b.time_zone='Asia/Shanghai' AND b.cutoff_utc=? ORDER BY d.rank, d.event_id
  `).all(issueWindow(issue).until);
  return hash({ issue, pages, items });
}

function alreadySynced(file: string, key: string) {
  if (!existsSync(file)) return false;
  try { return (readJson(file) as {editionKey?: string})?.editionKey === key; }
  catch { return false; }
}

export async function dailyTick(db: DatabaseSync, directory: string, now: Date, config: Schedule, ops: Operations) {
  const { issue, slot } = scheduleSlot(now);
  if (!slot) return 'waiting';
  const { until } = issueWindow(issue);
  const latest = () => String(db.prepare("SELECT MAX(cutoff_utc) cutoff FROM daily_report WHERE time_zone='Asia/Shanghai'").get()?.cutoff ?? '');
  const file = (name: string) => join(directory,issue,name+'.json');
  if (latest() > until) return 'newer';
  if (latest() !== until && !existsSync(file('checked-' + slot))) {
    const first = file('manifest');
    if (!existsSync(first)) await ops.collect(issue, first);
    const initial = readJson(first);
    const snapshot = readManifest(initial);
    assert.equal(snapshot.window.issue,issue);
    const reviewed = db.prepare('SELECT unselected FROM edition_coverage WHERE manifest_hash=?').get(snapshot.manifestHash);
    if (!reviewed) registerDailyCandidates(db,initial);
    async function decide(value: unknown, name: string) {
      const audit = file('review-' + name);
      if (!existsSync(audit)) writeJsonFile(audit,reviewDaily(value,null,undefined,loadPaperInterests(db)));
      const target = file('assessment-' + name);
      if (!existsSync(target)) writeJsonFile(target,await ops.assess(value, target + '.progress'));
      const decision = readJson(target);
      const result = transaction(db, () => latest() >= until ? null : publishDaily(db,value,decision));
      if (result?.issues.length) await ops.enrich(issue).catch(() => console.warn('日报已保存，配图暂未完成。'));
    }
    if (!reviewed?.unselected) await decide(initial,'initial');
    if (slot !== '1340' && latest() < until) {
      const next = file('recovered-' + slot);
      if (!existsSync(next)) {
        const result = recoverDaily(db,initial);
        if (result.status === 'ready') writeJsonFile(next,result.manifest);
      }
      if (existsSync(next)) {
        const value = readJson(next);
        const recovered = readManifest(value);
        assert.equal(recovered.recoveryOf,snapshot.manifestHash);
        if (!db.prepare('SELECT 1 FROM edition_coverage WHERE manifest_hash=? AND unselected=1').get(recovered.manifestHash))
          await decide(value,slot);
      }
    }
    writeJsonFile(file('checked-'+slot),{at:now.toISOString()});
  }
  if (latest() !== until) return 'no-edition';
  const report = getReport(db, issue);
  assert(report.items.length);
  if (!config.pages) return 'local';
  const marker = file('synced-' + slot);
  const key = editionKey(db, issue, config.pages);
  if (!alreadySynced(marker, key)) {
    await ops.sync(issue,config.pages);
    assert.equal(editionKey(db, issue, config.pages), key, '同步期间日报已更新，需要重新同步');
    writeJsonFile(marker,{at:now.toISOString(),count:report.items.length,editionKey:key});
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

export function startDailySchedule(db: DatabaseSync, cli: string) {
  const path = db.location();
  if (!path) return;
  const file = path + '.schedule.json';
  let running = false, completed = '', retryAt = 0;
  const check = () => {
    const now = new Date();
    const {issue,slot} = scheduleSlot(now);
    if (!slot || running || Date.now()<retryAt || !existsSync(file)) return;
    try {
      const config = readJson(file) as Schedule;
      if (config.enabled !== true) return;
      if (completed===issue+slot) {
        if (!config.pages) return;
        const marker = join(path+'.editions',issue,'synced-'+slot+'.json');
        const latest = db.prepare("SELECT MAX(cutoff_utc) cutoff FROM daily_report WHERE time_zone='Asia/Shanghai'").get();
        if (latest?.cutoff !== issueWindow(issue).until || alreadySynced(marker, editionKey(db,issue,config.pages))) return;
      }
    }
    catch { console.warn('日报调度配置格式错误。'); return; }
    running = true;
    void exec(process.execPath,['--env-file-if-exists=.env',cli,'schedule-daily','--db',path],
      { cwd:root, windowsHide:true, timeout:3600000 }).then(({stdout})=>{
        if (!stdout.includes('"busy"')) completed=issue+slot;
      }).catch(()=>{
        retryAt=Date.now()+10*60000;
        console.warn('日报任务未完成，10 分钟后重试。');
      }).finally(()=>{running=false;});
  }
  check();
  const timer = setInterval(check,60000).unref();
  return () => clearInterval(timer);
}
