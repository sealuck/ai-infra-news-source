import assert from 'node:assert/strict';
import test from 'node:test';
import { seedDatabase } from '../src/app/config.js';
import { configuredSources } from '../src/app/daily.js';
import { prepareManualArchive } from '../src/app/manual-archive.js';
import { prepareAssistantArchiveProposal, projectTools, type PendingAssistantProposal } from '../src/app/project-agent-tools.js';
import { openDatabase } from '../src/db/connection.js';

test('assistant business tools propose writes and retain their original validation', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const proposals: PendingAssistantProposal[] = [];
    const tools = projectTools(db, undefined, undefined, proposal => proposals.push(proposal));
    const action = tools.find(tool => tool.name === 'project_action')!;
    const args = { action: 'follow-author', input: { name: 'Fictional Author', handle: 'fixture_author' } };
    await action.execute('preview', args);
    assert.equal(proposals.length, 0);
    await action.execute('propose', { ...args, apply: true });
    await action.execute('propose_again', { ...args, apply: true });
    assert(!configuredSources(db).accounts.includes('fixture_author'));
    assert.equal(proposals.length, 2);
    assert.equal(proposals[0].kind, 'project-action');
    assert.match(proposals[0].confirm(), /^\/configure\?tab=watch/);
    assert(configuredSources(db).accounts.includes('fixture_author'));
    assert.throws(proposals[1].confirm, /已在关注名单/);
  } finally {
    db.close();
  }
});

test('assistant archive confirmation retains the original duplicate snapshot', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const link = 'https://example.org/workbench-fixture';
    const preview = await prepareManualArchive(db, new URLSearchParams({ links: link, kind: 'auto' }), {
      read: async () => '<title>Archive fixture</title>',
      codex: async () => ({}),
      request: async () => { throw new Error('Unexpected network call in isolated archive test'); },
    });
    assert.equal(preview.matches.length, 0);
    const proposal = prepareAssistantArchiveProposal(db, preview, { digest: 'Archiving test evidence.' });
    const conflictingProposal = prepareAssistantArchiveProposal(db, preview, { digest: 'Outdated draft.' });
    assert.equal(proposal.kind, 'archive');
    assert(proposal.details.some(detail => detail.href === link));
    assert(proposal.details.some(detail => detail.text.includes('Archiving test evidence.')));
    const recordCount = db.prepare('SELECT count(*) AS count FROM event').get()!.count;
    assert.match(proposal.confirm(), /^\/archive\?entry=/);
    assert.equal(db.prepare('SELECT count(*) AS count FROM event').get()!.count, Number(recordCount) + 1);
    assert.throws(conflictingProposal.confirm, /匹配的条目已变化/);
  } finally {
    db.close();
  }
});

test('paper archive keeps verified background and links when the model omits their citations', async () => {
  const db = openDatabase(':memory:');
  try {
    seedDatabase(db);
    const link = 'https://arxiv.org/abs/2601.12345';
    const signedByline = 'https://arxiv.org/html/2601.12345v2';
    const priorWork = 'https://doi.org/10.1000/example-work';
    const preview = await prepareManualArchive(db, new URLSearchParams({ links: link, kind: 'auto' }), {
      read: async url => {
        if (url === link) return `<meta name="citation_arxiv_id" content="2601.12345v2">
          <meta name="citation_title" content="Kernel Scheduling Test"><meta name="citation_author" content="Example, Ada">
          <meta property="og:description" content="This paper describes a scheduler.">
          <div class="submission-history">[v2] Wed, 21 Jan 2026 16:09:29 UTC
          [v1] Sat, 10 Jan 2026 09:00:51 UTC</div>`;
        assert.equal(url, signedByline);
        return `<article class="ltx_document"><div class="ltx_creator">
          <span class="ltx_personname">Ada Example</span><span class="ltx_affiliation_institution">Example University</span>
          </div><div class="ltx_abstract">Abstract</div></article>`;
      },
      career: async paper => {
        assert.equal(paper.firstDate, '2026-01-10');
        return { authors: [{ name: 'Ada Example', works: [{ title: 'Scheduling Basics', url: priorWork, date: '2025-11-10', position: 2 }] }],
          gap: undefined };
      },
      codex: async (_instructions, input) => {
        if (!JSON.parse(input).paperByline) return {
          problem: '传统调度器需要反复试验不同的执行顺序。',
          method: '作者在编译时比较各条可行路径，提前确定执行顺序。',
          result: '测试表明新方案减少了调度开销。',
        };
        assert.deepEqual(JSON.parse(input).paperByline.byline, [{ name: 'Ada Example', affiliations: ['Example University'] }]);
        return { title: 'Kernel Scheduling Test', digest: 'Scheduler evidence.'.repeat(20), authorBackground: 'Unsupported biography.',
          researchLinks: ['https://example.net/unverified'], affiliations: 'Unverified University' };
      },
    });
    assert.match(preview.draft.digest, /^传统调度器.*调度开销。$/);
    assert.equal(preview.draft.affiliations, 'Example University');
    assert.match(preview.draft.authorBackground, /Ada Example.*2025.*Scheduling Basics.*第 2 位/);
    assert.deepEqual(preview.research.map(source => source.url), [priorWork, signedByline]);
    assert.deepEqual(preview.warnings, []);
    const proposal = prepareAssistantArchiveProposal(db, preview);
    assert(proposal.details.some(detail => detail.href === priorWork));
    const safe = prepareAssistantArchiveProposal(db, preview, { authorBackground: '不可采信' }, true);
    assert(!safe.details.some(detail => detail.href === priorWork || /Scheduling Basics|不可采信/.test(detail.text)));
    assert(safe.details.some(detail => detail.href === signedByline));
    assert.match(proposal.title, /含待核实信息/);
    assert.match(proposal.confirm(), /^\/archive\?entry=/);
    const row = db.prepare('SELECT summary_json AS summary FROM event_revision WHERE event_id = ?').get('arxiv:2601.12345');
    assert.deepEqual(JSON.parse(String(row?.summary)).researchLinks, preview.research);
  } finally {
    db.close();
  }
});
