import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../src/db/connection.js';
import { catalogAwardAuthors, loadPaperAwardCatalog } from '../src/app/paper-award-catalog.js';
import { compactPaperAward, paperAwardsForEvidence, verifiedPaperAwards } from '../src/app/paper-credits.js';

test('2026 SIGIR main award and ICML author highlights follow publication order', () => {
  const rows = loadPaperAwardCatalog().filter(r => r.year === 2026);
  const authors = catalogAwardAuthors();
  const main = rows.filter(r => r.venue === 'SIGIR' && r.award === 'Best Paper Award');
  assert.deepEqual(main.map(r => r.doi), ['10.1145/3805712.3809724']);
  assert.deepEqual(authors.filter(a => a.workIndex === main[0].workIndex).map(a => [a.authorId, a.awardInfo.position]),
    [['https://openalex.org/A5039887394', 1], ['https://openalex.org/A5140002964', 2]]);
  const paper = rows.find(r => r.venue === 'ICML' && r.paperUrl?.includes('morris26a'))!;
  const positions = authors.filter(a => a.workIndex === paper.workIndex);
  assert.equal(positions.find(a => a.name === 'Chuan Guo')?.awardInfo.position, 3);
  assert.equal(positions.find(a => a.name === 'Narine Kokhlikyan')?.awardInfo.position, 4);
  assert.equal(rows.filter(r => r.venue === 'MLSys').length, 4);
});

test('NeurIPS 2026 includes all official winners with public sources and uses the award byline', () => {
  const records = loadPaperAwardCatalog().filter(r => r.venue === 'NeurIPS' && r.year === 2026 && r.award.startsWith('Best Paper'));
  assert.equal(records.filter(r => r.award.startsWith('Best Paper Award')).length, 5);
  assert.equal(records.filter(r => r.award.includes('Runner-Up')).length, 4);
  assert.equal(records.filter(r => r.award.includes('Evaluations and Datasets Track')).length, 3);
  for (const row of records) {
    assert.equal(row.announcedOn, '2026-12-08');
    assert.equal(row.sourceUrl, 'https://blog.neurips.cc/2026/12/08/neurips-2026-best-paper-awards/');
    assert.ok(row.workIndex && row.matchedAuthors?.length);
    assert.equal(new Set(row.matchedAuthors.map(a => a.id)).size, row.matchedAuthors.length);
  }
  const db = openDatabase(':memory:');
  try {
    const awards = verifiedPaperAwards(db);
    const row = records.find(r => r.arxivId === '2612.15599')!;
    const author = row.matchedAuthors!.find(a => a.name === 'Hanna Wallach')!;
    const [direct] = paperAwardsForEvidence([{ date: '2026-12-08', notes: [],
      identities: [{ name: author.name, authorId: author.id, paper: row.workIndex! }] }], awards);
    assert.equal(direct.awardInfo.position, 6);
    assert.equal(compactPaperAward(direct.awardInfo, true), '2026 NeurIPS 评测与数据集赛道最佳论文亚军');
    const move = records.find(r => r.arxivId === '2609.15780')!;
    const first = move.matchedAuthors!.find(a => a.name === 'Justin Kay')!;
    const lookup = (date: string) => paperAwardsForEvidence([{ date, notes: [],
      identities: [{ name: first.name, authorId: first.id, paper: 'https://openalex.org/W1234' }] }], awards);
    assert.equal(lookup('2026-12-07').some(n => n.awardInfo.year === 2026 && n.awardInfo.venue === 'NeurIPS'), false);
    assert.ok(lookup('2026-12-09').some(n => n.awardInfo.year === 2026 && n.awardInfo.venue === 'NeurIPS'));
  } finally { db.close(); }
});
