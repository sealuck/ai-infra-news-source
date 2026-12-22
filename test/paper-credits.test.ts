import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importDigests } from '../src/app/import-digests.js';
import { loadPaperAwardCatalog } from '../src/app/paper-award-catalog.js';
import { compactPaperAward, paperAwardsForEvidence, paperAwardsFromByline, verifiedPaperAwards, verifiedProjectOrganizations, type PaperCredit } from '../src/app/paper-credits.js';
import { enrichPaperReadings, parsePaperHtml, readPaperReading } from '../src/app/paper-reading.js';
import { publicSnapshot } from '../src/app/public-snapshot.js';
import { getEvent, listItems } from '../src/app/queries.js';
import { openDatabase } from '../src/db/connection.js';
import { cards, paperCredits } from '../src/web/views.js';
import { draftFor, readingCards, revisionWorkspace } from '../src/web/workspace.js';

test('news cards highlight whole company bylines without matching names, handles or schools', () => {
  const row: Parameters<typeof cards>[0][number] = {
    id: 'astra', event_id: 'official-feed:https://openai.com/index/introducing-gpt-6-3-astra',
    state: 'inbox', state_version: 1, title: 'GPT-6.3 Astra', topic_id: 'models', kind: 'technical_update',
    hasDetail: false, date: '2026-12-12', published: { precision: 'date', calendarDate: '2026-12-12' },
    included_on: null, report_section: 'new', archived_at: null, labels: [], blocks: [], sources: [],
    authors: ['OpenAI'], affiliations: [], authorNotes: new Map(),
  };
  const marked = (name: string) => '<strong class="paper-credit-institution">' + name + '</strong>';
  for (const readOnly of [false, true]) {
    const render = (item: typeof row) => cards([item], id => id, false, '', readOnly);
    assert.ok(render(row).includes('<dt>作者</dt><dd>' + marked('OpenAI') + '</dd>'));
    const aliases = ['Google DeepMind', '英伟达', 'microsoft research', 'International Business Machines',
      'baidu', 'Baidu Inc.', 'Baidu Research', '百度', '百度智能云', '阿里', '阿里巴巴', '阿里云',
      'Alibaba Group', 'Alibaba Cloud', 'Aliyun', 'Qwen Team', '阿里达摩院',
      '字节跳动', 'bytedance', 'ByteDance Seed', 'ByteDance Research', '火山引擎', 'Volcengine',
      '小红书', 'XiaoHongShu', 'REDnote', '美团', 'Meituan', 'Meituan-Dianping',
      'Meituan LongCat Team', 'Meituan LongCat', 'LongCat Team', 'longcat'];
    const plain = ['Alice Chen', 'Amy OpenAI', '@OpenAI', 'OpenAI_dev', '小腾讯', 'ETH Zurich', '苏黎世联邦理工学院',
      'Ali', 'Asif Ali Khan', '@Baidu', 'ByteDance_dev', 'A&B'];
    const release = render({ ...row, kind: 'release', authors: [...aliases, ...plain] });
    assert.ok(release.includes('<dt>作者</dt><dd>' + [...aliases.map(marked), ...plain].join('、').replace('&', '&amp;') + '</dd>'));
    assert.doesNotMatch(render({ ...row, kind: 'paper' }), /paper-credit-institution/);
    const signed = render({ ...row, kind: 'paper', affiliations: [...aliases, 'notMeituan', 'RED', 'XHS'] });
    for (const name of aliases) assert.ok(signed.includes(marked(name)), name);
    assert.ok(signed.includes('notMeituan、RED、XHS'));
    const mention = render({ ...row, authors: ['@LongCat', 'LongCat-Flash'], blocks: [{ text: '测试 LongCat 模型。' }] });
    assert.ok(mention.includes('测试 LongCat 模型。'));
    assert.doesNotMatch(mention, /paper-credit-institution/);
  }
});

test('institution aliases in cards and details preserve addresses and avoid namesakes', () => {
  for (const view of ['card', 'detail'] as const) {
    const html = paperCredits(['Asif Ali Khan', 'Ali'], ['Baidu Inc., Beijing, China', 'ali', 'Ali Khan University',
      '阿里地区', 'ByteDance Seed, Singapore', 'NotBaidu', 'Seed'], new Map(), view);
    assert.ok(html.includes('Asif Ali Khan、Ali'));
    assert.ok(html.includes('<strong class="paper-credit-institution">Baidu Inc.</strong>, Beijing, China'));
    assert.ok(html.includes('<strong class="paper-credit-institution">ali</strong>、Ali Khan University、阿里地区'));
    assert.ok(html.includes('<strong class="paper-credit-institution">ByteDance Seed</strong>, Singapore、NotBaidu、Seed'));
  }
});

test('project organization credits use the repository identified by a PR or release source', () => {
  const references = [
    { source: 'github-pr', url: 'https://github.com/vllm-project/vllm/pull/123' },
    { source: 'github-release', url: 'https://github.com/vllm-project/vllm/releases/tag/test/v1?from=feed' },
    { source: 'github-pr', url: 'https://github.com/another-org/sglang/pull/123' },
    { source: 'digest-reference', url: 'https://github.com/sgl-project/sglang/pull/123' },
  ];
  assert.deepEqual(verifiedProjectOrganizations(references), [
    { name: 'PyTorch Foundation', url: 'https://pytorch.org/blog/pytorch-foundation-welcomes-vllm/' },
  ]);
});

test('catalogue award matches the verified author without a locally reviewed anchor paper', () => {
  const cacheBlend = loadPaperAwardCatalog().find(record => record.venue === 'EuroSys' && record.title.startsWith('CacheBlend:'));
  const author = cacheBlend?.matchedAuthors?.find(author => author.name === 'Jiayi Yao');
  assert.ok(cacheBlend?.workIndex && author);
  const db = openDatabase(':memory:');
  try {
    const awards = verifiedPaperAwards(db);
    const evidence = (authorId: string, paper: string, date: string) => [{ date, notes: [],
      identities: [{ name: author.name, authorId, paper }] }];
    const [direct] = paperAwardsForEvidence(evidence(author.id, cacheBlend.workIndex, '2024-05-26'), awards);
    assert.match(direct.label, /CacheBlend.+EuroSys 2025 Best (?:Paper|Papers)/);
    assert.equal(direct.url, 'https://2025.eurosys.org/awards.html');
    assert.equal(direct.forCurrentPaper, true);
    assert.equal(direct.awardInfo.position, cacheBlend.authors!.indexOf(author.name) + 1);
    const [later] = paperAwardsForEvidence(evidence(author.id, 'https://openalex.org/W112233', '2026-12-08'), awards);
    assert.equal(later.label, direct.label);
    assert.equal(later.forCurrentPaper, undefined);
    assert.deepEqual(paperAwardsForEvidence(evidence('https://openalex.org/A112233', 'https://openalex.org/W112233', '2026-12-08'), awards), []);
  } finally {
    db.close();
  }
});

test('a shared paper award is shown once and keeps its specific award category', () => {
  const authors = ['Later Author', 'First Author'];
  const notes = new Map<string, PaperCredit>(authors.map((name, index) => [name.toLowerCase(), {
    name, label: 'Full Paper Title', url: 'https://example.com/awards', workIndex: 'https://openalex.org/W123',
    awardInfo: { venue: 'ASPLOS', year: 2026, name: 'Best Paper Honorable Mention', position: 2 - index },
  }]));
  const priorAward = paperCredits(authors, [], notes, 'card');
  assert.match(priorAward, /<mark class="paper-credit-award">First Author 曾以一作获 2026 ASPLOS 最佳论文荣誉提名<\/mark>/);
  assert.doesNotMatch(priorAward, /<mark class="paper-credit-award">Later Author<\/mark>/);
  assert.doesNotMatch(priorAward, /第 2 作者|Full Paper Title/);
  for (const note of notes.values()) note.forCurrentPaper = true;
  const currentAward = paperCredits(authors, [], notes, 'card');
  assert.equal(currentAward.match(/2026 ASPLOS 最佳论文荣誉提名/g)?.length, 1);
  assert.match(currentAward, /<dt>奖项<\/dt>/);
  assert.doesNotMatch(currentAward, /曾获|曾以|Full Paper Title/);
  assert.equal(paperCredits(authors, [], notes, 'detail').match(/Full Paper Title/g)?.length, 2);
});

test('an unindexed paper can show prior awards with a signed identifier or a verified coauthor group', () => {
  const db = openDatabase(':memory:');
  try {
    const awards = verifiedPaperAwards(db);
    const byline = parsePaperHtml(`<article class="ltx_document"><span class="ltx_creator">
      <span class="ltx_personname">Zhe Zhou</span><span class="ltx_role_email">
      <a href="mailto:zhouzhe956@pku.edu.cn">Contact</a></span></span></article>`).byline;
    const find = (authors: string[], signature = byline, date = '2026-12-09') =>
      paperAwardsFromByline('arxiv:2612.14413', date, authors, signature, [], awards);
    const [zhou] = find(['Zhe Zhou', 'Zhuohang Bian']);
    assert.equal(compactPaperAward(zhou.awardInfo!), '曾以一作获 2023 PLDI 杰出论文');
    assert.deepEqual(find(['Zhe Zhou'], []), []);
    assert.deepEqual(find(['Zhe Zhou', 'Zhe Zhou']), []);
    assert.deepEqual(find(['Zhe Zhou'], byline, '2022-12-09'), []);
    assert.deepEqual(find(['Zhe Zhou'], [{ ...byline[0], orcid: '0000-0001-9831-2202' }]), []);
    const [guo] = find(['Jian Lin', 'Jiazhi Mi', 'Zicong Hong', 'Song Guo'], []);
    assert.equal(compactPaperAward(guo.awardInfo!), '曾以第 2 作者获 2020 IEEE TC 最佳论文');
    assert.deepEqual(find(['Jian Lin', 'Jiazhi Mi', 'Song Guo'], []), []);
    assert.deepEqual(paperAwardsFromByline('arxiv:2612.14413', '2026-12-09', ['Zhe Zhou'], byline, [{
      date: '2026-12-09', identities: [{ name: 'Zhe Zhou', authorId: 'https://openalex.org/A123', paper: 'https://openalex.org/W123' }], notes: [],
    }], awards), []);
  } finally { db.close(); }
});

test('numbered affiliations, plain-text contact addresses and ORCID aliases match catalogue awards', () => {
  const db = openDatabase(':memory:');
  try {
    const authors = ['Example Author', 'Jason Cong', 'Kexin Pei', 'Yakup Koray Budanaz'];
    const { byline } = parsePaperHtml(`<article class="ltx_document">
      <span class="ltx_creator"><span class="ltx_personname">Example Author<sup>1</sup>, and Jason Cong<sup>2</sup></span>
        <span class="ltx_role_affiliation"><sup>1</sup>Microsoft Research<sup>2</sup>UCLA
          <br>Email: example@microsoft.com, cong@cs.ucla.edu</span></span>
      <span class="ltx_creator"><span class="ltx_personname">Kexin Pei</span>
        <span class="ltx_role_affiliation">University of Chicago</span>
        <span class="ltx_role_email"><a href="mailto:">kpei@uchicago.edu</a></span></span>
      <span class="ltx_creator"><span class="ltx_personname">Yakup Koray Budanaz</span>
        <span class="ltx_role_affiliation">ETH Zurich</span><a href="https://orcid.org/0009-0008-7855-2290">ORCID</a></span>
    </article>`, authors);
    assert.deepEqual(byline.map(author => [author.name, author.affiliations]), [
      ['Example Author', ['Microsoft Research']], ['Jason Cong', ['UCLA']],
      ['Kexin Pei', ['University of Chicago']], ['Yakup Koray Budanaz', ['ETH Zurich']],
    ]);
    const awards = paperAwardsFromByline('arxiv:2612.16421', '2026-12-11', authors, byline, [], verifiedPaperAwards(db));
    assert.deepEqual(awards.map(author => [author.name, compactPaperAward(author.awardInfo!)]), [
      ['Jason Cong', '曾以第 10 作者获 2022 FPGA 最佳论文'],
      ['Kexin Pei', '曾以一作获 2017 SOSP 最佳论文'],
      ['Yakup Koray Budanaz', '曾获 2025 ACM 戈登贝尔气候建模奖'],
    ]);
    const affiliations = ['Microsoft Research, Redmond', 'IBM', 'ETH Zurich, Zurich, Switzerland',
      'Department of Computer Science, ETH Zürich',
      'Zhejiang University', 'Allen Institute for AI'];
    for (const presentation of ['card', 'detail'] as const) {
      const credits = paperCredits(authors, affiliations, new Map(), presentation);
      assert.match(credits, /<strong class="paper-credit-institution">Microsoft Research<\/strong>, Redmond/);
      assert.match(credits, /<strong class="paper-credit-institution">IBM<\/strong>、苏黎世联邦理工学院、Department of Computer Science, 苏黎世联邦理工学院、Zhejiang University、Allen Institute for AI<\/dd>/);
      assert.doesNotMatch(credits, /Zurich, Switzerland/);
    }
    assert.equal(paperAwardsFromByline('arxiv:2612.16421', '2026-12-11', ['Jason Cong'], [{
      name: 'Jason Cong', groupEmailHashes: ['uncorroborated'],
    }], [], verifiedPaperAwards(db)).length, 0);
  } finally { db.close(); }
});

test('an independently verified OpenAlex correction applies only to the signed work', () => {
  const db = openDatabase(':memory:');
  try {
    const awards = verifiedPaperAwards(db);
    const authorId = 'https://openalex.org/A5161493748';
    const canonicalId = 'https://openalex.org/A5059293268';
    const evidence = (paper: string, date: string, id = authorId) =>
      [{ date, identities: [{ name: 'Niansong Zhang', authorId: id, paper }], notes: [] }];
    const [tenon] = paperAwardsForEvidence(evidence('https://openalex.org/W7237262569', '2026-11-19'), awards);
    assert.equal(compactPaperAward(tenon.awardInfo), '曾以第 6 作者获 2026 TRETS 最佳论文');
    const [air] = paperAwardsForEvidence(evidence('https://openalex.org/W7124680514', '2025-10-16', canonicalId), awards);
    assert.equal(compactPaperAward(air.awardInfo), '曾以一作获 2025 ISPD 最佳论文');
    assert.deepEqual(paperAwardsForEvidence(evidence('https://openalex.org/W112233', '2026-11-19'), awards), []);
  } finally {
    db.close();
  }
});

test('paper credit enrichment handles brief editions, retries and award identity without matching names alone', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T12:00:00Z') });
  const anchor = '2611.29590';
  const later = '2612.10001';
  const namesake = '2612.10002';
  const authorId = 'https://openalex.org/A123';
  const workLink = 'https://doi.org/10.1234/compiler-study';
  const affiliation = 'Engineering NVIDIA Research, Santa Clara · notOpenAI';
  const ids = [anchor, later, namesake];
  const published = { precision: 'instant' as const, utc: '2026-12-07T02:00:00.000Z' };
  let laterStatus = 503;
  let worksStatus = 200;
  const htmlRequests: string[] = [];
  context.mock.method(globalThis, 'fetch', async (input: URL | string) => {
    const url = new URL(input);
    if (url.hostname === 'arxiv.org') {
      htmlRequests.push(url.href);
      return new Response('<article class="ltx_document"><div class="ltx_creator">'
        + '<span class="ltx_personname">Sean Welleck</span><span class="ltx_affiliation_institution">' + affiliation
        + '</span></div></article>');
    }
    assert.equal(url.hostname, 'api.openalex.org');
    const paper = ids.find(id => url.pathname.toLowerCase().endsWith(id));
    if (paper === later && laterStatus !== 200) return new Response('', { status: laterStatus });
    if (paper) {
      return Response.json({ id: 'https://openalex.org/W' + (100 + ids.indexOf(paper)),
        doi: 'https://doi.org/10.48550/arXiv.' + paper,
        authorships: [{ raw_author_name: 'Sean Welleck',
          author: { id: paper === namesake ? 'https://openalex.org/A456' : authorId, display_name: 'Sean Welleck' } }] });
    }
    if (url.searchParams.has('search')) return Response.json({ results: [] });
    const id = /A\d+/.exec(url.searchParams.get('filter') ?? '')?.[0];
    assert.equal(url.searchParams.get('sort'), 'cited_by_count:desc');
    if (worksStatus !== 200) return new Response('', { status: worksStatus });
    return Response.json({ results: [{
      id: 'https://openalex.org/W212', title: 'Verified Prior Compiler Study', doi: workLink,
      publication_date: '2025-01-03', cited_by_count: 63,
      primary_location: { source: { type: 'conference' } },
      authorships: [{ author: { id: 'https://openalex.org/' + id } }],
    }] });
  });
  const directory = mkdtempSync(join(tmpdir(), 'paper-credit-'));
  const file = join(directory, 'workbench.sqlite');
  const db = openDatabase(file);
  try {
    importDigests(db, { schemaVersion: 1, id: 'auto-paper-credit-test', source: 'test', entries: ids.map(id => ({
      eventId: 'arxiv:' + id, eventKind: 'paper', revisionKey: 'v1', topicId: 'compiler/mlir',
      title: '用于 GPU 的 MLIR 编译器', reasonToRead: '编译实现', targets: [],
      summary: { reviewDepth: 'brief', digest: '编译器实现。', background: { authors: ['Sean Welleck'] } },
      primary: { source: 'arxiv', scope: id, externalId: id, revisionKey: 'v1', url: 'https://arxiv.org/abs/' + id + 'v1',
        published, submitted: null, payload: { title: 'MLIR Compiler ' + id, abstract: 'We present an MLIR compiler.',
          authors: ['Sean Welleck'], history: [{ version: 'v1', submittedAt: published.utc }] } },
      references: [], reports: [{ issue: id === anchor ? '2026-12-07' : '2026-12-08', section: 'new' }],
    })) });
    const outcomes = await enrichPaperReadings(db, () => true, 1);
    const delayed = outcomes.find(outcome => outcome.eventId === 'arxiv:' + later)!;
    assert.equal(delayed.retry, true);
    assert.equal(readPaperReading(db, delayed.revisionId)?.evidence.authorEvidence, undefined);
    assert.equal(htmlRequests.length, 3);
    const readyToRetry = db.prepare("UPDATE paper_reading SET retry_after_utc = '2000-01-01T00:00:00Z' WHERE revision_id = ?");
    readyToRetry.run(delayed.revisionId);
    laterStatus = 404;
    assert.deepEqual((await enrichPaperReadings(db)).map(outcome => outcome.retry), [true]);
    assert.equal(db.prepare('SELECT retry_after_utc FROM paper_reading WHERE revision_id = ?').get(delayed.revisionId)?.retry_after_utc,
      '2026-12-09T12:00:00.000Z');
    readyToRetry.run(delayed.revisionId);
    laterStatus = 200;
    worksStatus = 429;
    assert.deepEqual((await enrichPaperReadings(db)).map(outcome => outcome.retry), [true]);
    const partial = readPaperReading(db, delayed.revisionId)?.evidence;
    assert.equal(partial?.authorEvidencePending, true);
    assert.equal(partial?.authorEvidence?.identities?.length, 1);
    assert.equal(partial?.authorEvidence?.notes?.length, 0);
    readyToRetry.run(delayed.revisionId);
    worksStatus = 200;
    assert.deepEqual((await enrichPaperReadings(db)).map(outcome => outcome.retry), [false]);
    assert.equal(htmlRequests.length, 3);
    const ready = readingCards(db, listItems(db, 'current'));
    const laterCard = cards(ready.filter(row => row.event_id === 'arxiv:' + later), id => id);
    const namesakeCard = cards(ready.filter(row => row.event_id === 'arxiv:' + namesake), id => id);
    assert.match(laterCard, /<mark class="paper-credit-award">Sean Welleck 曾以第 5 作者获 2021 NeurIPS 杰出论文<\/mark>/);
    assert.match(laterCard, /Engineering <strong class="paper-credit-institution">NVIDIA Research<\/strong>, Santa Clara · notOpenAI/);
    assert.doesNotMatch(laterCard, /MAUVE · NeurIPS 2021 杰出论文奖/);
    assert.doesNotMatch(namesakeCard, /杰出论文奖/);
    assert.match(namesakeCard, /Sean Welleck/);
    assert.doesNotMatch(namesakeCard, /paper-credit-name|paper-credit-award/);
    assert.doesNotMatch(namesakeCard, /Verified Prior Compiler Study|paper-credit-note/);
    const event = getEvent(db, 'arxiv:' + later);
    assert.match(revisionWorkspace(db, event, event.revisions[0], draftFor(db, event, event.revisions[0]), true, true),
      /MAUVE · NeurIPS 2021 杰出论文奖/);
    const other = getEvent(db, 'arxiv:' + namesake);
    assert.match(revisionWorkspace(db, other, other.revisions[0], draftFor(db, other, other.revisions[0]), true, true),
      /href="https:\/\/doi\.org\/10\.1234\/compiler-study"[^>]*>第一作者 · Verified Prior Compiler Study/);
    const publicDb = publicSnapshot(file, '2026-12-08', '2026-12-08', { includeArchives: false });
    try {
      assert.equal(publicDb.prepare('SELECT 1 FROM event WHERE id = ?').get('arxiv:' + anchor), undefined);
      const publicRows = readingCards(publicDb, listItems(publicDb, 'current', { publicEditions: true }), true);
      const publicCards = cards(publicRows, id => id, false, '', true);
      assert.match(publicCards, /曾以第 5 作者获 2021 NeurIPS 杰出论文/);
      assert.doesNotMatch(publicCards, /MAUVE · NeurIPS 2021 杰出论文奖/);
      const exported = getEvent(publicDb, 'arxiv:' + later);
      assert.match(revisionWorkspace(publicDb, exported, exported.revisions[0], draftFor(publicDb, exported, exported.revisions[0]), true, true),
        /MAUVE · NeurIPS 2021 杰出论文奖/);
    } finally { publicDb.close(); }
  } finally {
    db.close();
    rmSync(file, { force: true });
    rmdirSync(directory);
  }
});
