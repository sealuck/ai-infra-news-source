import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pdfSignature, readPaperPdf } from '../src/collectors/paper-pdf.js';
import { openAlexBylineName } from '../src/collectors/paper-author-sources.js';
import { enrichPaperReadings, paperSignature, readPaperReading } from '../src/app/paper-reading.js';
import { bylineIndex } from '../src/app/byline-index.js';
import { importDigests } from '../src/app/import-digests.js';
import { openDatabase } from '../src/db/connection.js';
import { paperBylines } from '../src/app/llm-assessment.js';

const key = '2612.12345v2';
const paper = { title: 'An Optimizing Compiler', authors: ['Jane Compiler', 'John Smith'] };
const lines = [paper.title, 'Jane Compiler1 John Smith2', '1Alpha University 2Beta Research', 'Abstract'];
const page = { stamp: key, lines, notes: [] };

test('a named IEEE footnote must cover the complete ordered byline and the right version',async()=>{
  const header = [paper.title, 'Jane Compiler, Member, IEEE, and John Smith, Senior Member, IEEE','Abstract'];
  const notes = ['This work was supported by Other University.',
    'Jane Compiler and John Smith are with the School of','Engineering, Example University (e-mail:','(Corresponding author: John Smith.)'];
  const signed=await pdfSignature(key,{stamp:key,lines:header,notes},paper);
  assert.deepEqual(signed?.affiliations,['School of Engineering, Example University']);
  assert.equal(signed?.corresponding,'John Smith');
  assert.equal(signed?.byline.length,2);
  const partial=await pdfSignature(key,{stamp:key,lines:header,notes:['Jane Compiler is with Other University.']},paper);
  assert(!partial?.affiliations.length);
  assert.equal(await pdfSignature(key,{stamp:'2612.11111v1',lines:header,notes},paper),null);
});

test('a truncated author roster requires an exact version stamp, complete ordered names and numbered evidence', async () => {
  const short = { title: paper.title, authors: ['Omar', 'Yunzhao', 'Z. Jonny', 'Y. Charlie'] };
  const row = 'Omar Basit 1 Yunzhao Liu 1 Z. Jonny Kong 1 Y. Charlie Hu 1';
  const signed = { stamp: key, lines: [paper.title, row, 'Abstract'], notes: ['1Purdue University.'] };
  const result = await pdfSignature(key, signed, short);
  assert.equal(result?.authorLine, row);
  assert.deepEqual(result?.byline.map(p => p.name), ['Omar Basit', 'Yunzhao Liu', 'Z. Jonny Kong', 'Y. Charlie Hu']);
  for (const variant of [{ ...signed, stamp: undefined }, { ...signed, notes: [] },
    { ...signed, lines: [paper.title, row.replace('Omar Basit 1 Yunzhao Liu 1', 'Yunzhao Liu 1 Omar Basit 1'), 'Abstract'] },
    { ...signed, lines: [paper.title, row + ' Other Name 1', 'Abstract'] }]) {
    assert.equal((await pdfSignature(key, variant, short))?.authorLine, undefined);
  }
});

test('inline PDF affiliations require complete name rows and exclude incidental employer notes', async () => {
  const solo = { title: paper.title, authors: ['Jane Compiler'] };
  const signed = await pdfSignature(key, { ...page, lines: [paper.title,
    'Jane Compiler, Example Inc. jane@example.test', 'Abstract'] }, solo, async () => assert.fail('layout is sufficient'));
  assert.deepEqual(signed?.byline[0].affiliations, ['Example Inc']);
  const many = await pdfSignature(key, { ...page, lines: [paper.title, 'Jane Compiler✉, Example Labs',
    'John Smith, North University', 'Results on Google Cloud'] }, paper);
  assert.deepEqual(many?.byline.map(row => row.affiliations), [['Example Labs'], ['North University']]);
  const noOrg = await pdfSignature(key, { ...page, lines: [paper.title, 'Jane Compiler, jane@example.test',
    'Abstract'], notes: ['*Work done while at Google.'] }, solo);
  assert.deepEqual(noOrg?.affiliations, []);
  assert.equal(await pdfSignature(key, { ...page, lines: [paper.title, 'Some Jane Compiler, Example Labs',
    'Abstract'] }, solo).then(result => result?.affiliations.length), 0);
});

test('PDFs can identify company signatures without an Inc. or Research suffix', async () => {
  for (const company of ['Baidu', '百度', 'Alibaba', '阿里云', 'ByteDance Seed', '字节跳动']) {
    const result = await pdfSignature(key, { ...page, lines: [paper.title, paper.authors.join(', '), company, 'Abstract'] }, paper);
    assert.deepEqual(result?.affiliations, [company]);
  }
});

test('PDF evidence requires the correct version, title and signed authors before invoking a model', async () => {
  for (const data of [{ ...page, stamp: '2612.12345v1' }, { ...page, lines: ['Different paper', ...lines.slice(1)] },
    { ...page, lines: [paper.title, 'Other Person', ...lines.slice(2)] }]) {
    assert.equal(await pdfSignature(key, data, paper, async () => assert.fail('wrong document')), null);
  }
  const numbered = await pdfSignature(key, page, paper, async () => assert.fail('complete numbered affiliations need no model'));
  assert.deepEqual(numbered?.affiliations, ['Alpha University', 'Beta Research']);
  assert.deepEqual(numbered?.byline.map(p => p.affiliations), [['Alpha University'], ['Beta Research']]);
  const ambiguous = { ...page, lines: [...lines.slice(0, 3), 'Unnumbered text', 'Abstract', 'Other University'] };
  const accepted = await pdfSignature(key, ambiguous, paper,
    async () => ({ affiliations: ['Beta Research', 'Jane Compiler', 'Invented Labs', 'Other University', 'Alpha University'] }));
  assert.deepEqual(accepted?.byline.map(p => p.affiliations), [['Alpha University'], ['Beta Research']]);
  assert.deepEqual(accepted?.affiliations, ['Beta Research', 'Alpha University']);
  const fallback = await pdfSignature(key, ambiguous, paper, async () => { throw new Error('offline'); });
  assert.deepEqual(fallback?.affiliations, ['Alpha University', 'Beta Research']);
});

test('PDF footnotes, team credits and ambiguous columns never invent per-author affiliations', async () => {
  const notes = ['1North University 2South Univer-', 'sity. Correspondence to: Jane Compiler jane@example.org'];
  const result = await pdfSignature(key, { lines: [lines[0], lines[1], 'Abstract'], notes }, paper,
    async fragments => {
      assert(!JSON.stringify(fragments).includes('@'));
      return { affiliations: ['North University', 'South University'] };
    });
  assert.deepEqual(result?.byline.map(a => a.affiliations), [['North University'], ['South University']]);
  const columns = await pdfSignature(key, { lines: [paper.title, 'Jane Compiler | John Smith', 'Alpha University | Beta Research', 'Abstract'], notes: [] }, paper);
  assert.deepEqual(columns?.affiliations, ['Alpha University', 'Beta Research']);
  assert(columns?.byline.every(p => !p.affiliations.length));
  const team = { stamp: key, lines: [paper.title, 'Compiler Team, Testing Studio*', 'Code: https://example.org', 'Abstract'],
    notes: ['*Corresponding to: Jane Compiler'] };
  assert.deepEqual((await pdfSignature(key, team, paper))?.affiliations, ['Testing Studio']);
  assert.deepEqual((await pdfSignature(key, team, paper))?.byline, []);
  assert.equal(await pdfSignature(key, { ...team, notes: [] }, paper), null);
});

test('OpenAlex recognizes spaces between initials but keeps order, hyphens and distinct letters', () => {
  assert.equal(openAlexBylineName('John C.S. Liu'), openAlexBylineName('Liu, John C. S.'));
  assert.equal(openAlexBylineName('Felix X.-F. Ye'), openAlexBylineName('Ye, Felix X. -F.'));
  for (const other of ['Smith, J. F.', 'Smith, F.-J.', 'Smith, J.-B.'])
    assert.notEqual(openAlexBylineName('J.-F. Smith'), openAlexBylineName(other));
});

// Small real single-page PDF, with byte offsets computed so the decoder exercises its normal path.
function document() {
  const text = 'BT /F 12 Tf 70 740 Td (An Optimizing Compiler) Tj 0 -20 Td (Jane Compiler) Tj 0 -20 Td (Alpha University) Tj 0 -20 Td (Abstract) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + text.length + ' >>\nstream\n' + text + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n', xref = 'xref\n0 6\n0000000000 65535 f \n';
  objects.forEach((value, i) => {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += (i + 1) + ' 0 obj\n' + value + '\nendobj\n';
  });
  return pdf + xref + 'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n' + pdf.length + '\n%%EOF';
}

test('the daily first pass reads HTML before PDFs, retaining HTML identifiers and skipping resolved or duplicate requests', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const papers = ['2612.10001', '2612.10002', '2612.10003', '2612.10004'].map(externalId => ({
    externalId, source: 'arxiv', scope: 'cs.PL', revisionKey: 'v2', published: { precision: 'unknown' as const },
    submitted: null, url: 'https://arxiv.org/abs/' + externalId + 'v2', payload: { title: paper.title, authors: ['Jane Compiler'] },
  }));
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url.replace('https://arxiv.org/', ''));
    if (url.includes('/pdf/')) return new Response(document());
    if (url.endsWith('10001v2')) throw new DOMException('timeout', 'TimeoutError');
    if (url.endsWith('10002v2')) return new Response('', { status: 404 });
    return new Response('<article class="ltx_document"><div class="ltx_creator"><span class="ltx_personname">Jane Compiler</span>'
      + (url.endsWith('10003v2') ? '<span class="ltx_role_affiliation">Equal contributions</span>'
        + '<a href="https://orcid.org/0000-0001-9831-2202">id</a>' : '<span class="ltx_role_affiliation">Beta Labs</span>')
      + '</div></article>');
  });
  let waits = 0;
  const rows = await paperBylines(db, [...papers, papers[1]], async () => { waits++; });
  assert.equal(waits, 6);
  assert.deepEqual(requests, [...papers.map(p => 'html/' + p.externalId + 'v2'),
    ...papers.slice(0, 3).map(p => 'pdf/' + p.externalId + 'v2')]);
  assert.equal(rows.get(papers[2].url)?.byline[0].orcid, '0000-0001-9831-2202');
  for (const p of papers.slice(0, 3)) {
    assert.deepEqual(rows.get(p.url)?.affiliations, ['Alpha University']);
    assert.equal(rows.get(p.url)?.url, p.url.replace('/abs/', '/pdf/'));
  }
  assert.deepEqual(rows.get(papers[3].url)?.affiliations, ['Beta Labs']);
});

test('background verification uses a versioned PDF after an HTML timeout and caches it independently', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const utc = '2026-12-02T12:00:00.000Z', externalId = key.slice(0, -2);
  const name = paper.authors[0];
  importDigests(db, { schemaVersion: 1, id: 'pdf', source: 'test', entries: [{
    eventId: 'arxiv:' + externalId, eventKind: 'paper', revisionKey: 'v2', topicId: 'compiler/mlir',
    title: paper.title, reasonToRead: paper.title, targets: [], references: [], reports: [{ issue: '2026-12-03', section: 'new' }],
    summary: { digest: paper.title, authorEvidence: { date: '2026-12-02', notes: [], identities: [
      { name, authorId: 'https://openalex.org/A54321', paper: 'https://openalex.org/W98765' },
    ] } },
    primary: { source: 'arxiv', scope: externalId, externalId, revisionKey: 'v2', url: 'https://arxiv.org/abs/' + key,
      published: { precision: 'instant', utc }, submitted: null, payload: { title: paper.title,
        abstract: 'Compiler test', authors: [name], history: [{ version: 'v1', submittedAt: utc }] } },
  }] });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    if (url.includes('/html/')) throw new DOMException('timeout', 'TimeoutError');
    return new Response(document());
  });
  const [job] = await enrichPaperReadings(db);
  assert.equal(job.retry, false);
  assert.equal(job.verification.affiliations, 'verified');
  const reading = readPaperReading(db, job.revisionId)!;
  assert.equal(reading.evidence.html, undefined);
  assert.equal(paperSignature(reading.evidence).url, 'https://arxiv.org/pdf/' + key);
  assert.deepEqual(bylineIndex(db).credits.get(job.revisionId)?.affiliations, ['Alpha University']);
  const record = (id: string) => ({ externalId: id, source: 'arxiv', scope: 'cs.PL', revisionKey: 'v2',
    published: { precision: 'instant' as const, utc }, submitted: null, url: 'https://arxiv.org/abs/' + id + 'v2',
    payload: { title: paper.title, authors: [name] } });
  const cached = record(externalId);
  const limit = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const rows = await paperBylines(db, [record('2612.10010'), cached, record('2612.10011')], async () => {});
  assert.equal(limit.mock.callCount(), 1);
  limit.mock.restore();
  assert.deepEqual(rows.get(cached.url)?.affiliations, ['Alpha University']);
  db.exec("UPDATE paper_reading SET retry_after_utc='2000-01-01'");
  await enrichPaperReadings(db);
  assert.deepEqual(requests, ['https://arxiv.org/html/' + key, 'https://arxiv.org/pdf/' + key]);
  assert.equal(await readPaperPdf('unversioned', paper), null);
});
