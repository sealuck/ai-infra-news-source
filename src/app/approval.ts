import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readJson } from '../core/json.js';
import { paperMetadata, type PaperMetadata } from '../core/paper.js';
import { plainText, readHtml, webEvidence } from '../collectors/arxiv.js';
import { verifyAuthor, type ProfileConfig } from '../collectors/author-profile.js';
import { root } from '../db/connection.js';
import type { Collection } from './publication.js';
import { finishArchiveVerification, queuedArchiveVerifications } from './review.js';

export interface Approval {
  paper: PaperMetadata;
  records: Collection['records'];
  organizationIds: string[];
  background?: { authors: string[]; affiliations: string[]; verified: unknown[] };
  verification: 'complete' | 'pending' | 'metadata-only';
}

async function verifyApprovedPaper(paper: PaperMetadata): Promise<Approval> {
  const profiles = (readJson(join(root, 'config', 'author-profiles.json')) as { profiles: ProfileConfig[] }).profiles
    .filter(profile => paper.authors.includes(profile.name));
  const approval: Approval = { paper, records: [], organizationIds: [], verification: 'metadata-only' };
  if (!profiles.length) return approval;

  const htmlUrl = 'https://arxiv.org/html/' + paper.id + paper.version;
  try {
    const heading = plainText((await readHtml(htmlUrl)).split(/class=["']ltx_abstract["']/i)[0]);
    const matching = profiles.filter(profile => heading.includes(profile.name) && heading.includes(profile.organization));
    approval.verification = 'pending';
    if (!matching.length) return approval;
    const affiliations = [...new Set(matching.map(profile => profile.organization))];
    approval.background = { authors: paper.authors, affiliations, verified: [] };
    approval.organizationIds = [...new Set(matching.map(profile => profile.organizationId))];
    approval.records.push({ alias: 'paper-header:' + paper.id + paper.version,
      record: webEvidence('arxiv-fulltext', htmlUrl, paper.id, { affiliations, excerpt: heading.slice(-1600) }) });

    const results = await Promise.all(matching.map(verifyAuthor));
    approval.verification = results.every(result => result.author && result.coverage.length === 0) ? 'complete' : 'pending';
    for (const result of results) {
      const author = result.author;
      if (!author) continue;
      approval.records.push(...result.records);
      const links = (aliases: string[]) => result.records.filter(item => aliases.includes(item.alias)).map(item =>
        ({ id: item.alias, url: item.record.url, source: item.record.source }));
      approval.background.verified.push({ name: author.name, organization: author.organization,
        references: links(author.identityEvidence), works: author.works.map(work =>
          ({ title: work.title, role: work.role, references: links(work.evidence) })) });
    }
    return approval;
  } catch {
    return { ...approval, verification: 'pending' };
  }
}

export function createArchiveVerifier(db: DatabaseSync) {
  let immediate: NodeJS.Immediate | undefined;
  let working = false;
  let stopped = false;

  async function drain() {
    while (!stopped) {
      const jobs = queuedArchiveVerifications(db, 3);
      if (!jobs.length) return;
      await Promise.all(jobs.map(async job => {
        const approval = await verifyApprovedPaper(job.paper);
        if (!stopped) finishArchiveVerification(db, job, approval);
      }));
    }
  }

  function wake() {
    if (stopped || immediate || working) return;
    immediate = setImmediate(() => {
      immediate = undefined;
      working = true;
      void drain().catch(error => console.error('Archive verification:', error)).finally(() => { working = false; });
    });
  }

  return { wake, stop() {
    stopped = true;
    if (immediate) clearImmediate(immediate);
  } };
}
