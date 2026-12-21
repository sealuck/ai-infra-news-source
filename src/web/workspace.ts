import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { entitiesByRevision, listComments, readEntryEdit, readEntryEdits, revisionEntities, saveEntry, sectionLabels, type EntryDraft, type Section } from '../app/entries.js';
import { paperLinks, readAbstractTranslation, readPaperMetadata, readPaperReading } from '../app/paper-reading.js';
import { paperAuthorNotes, storedPaperAuthorEvidence, verifiedPaperAwards, verifiedProjectOrganizations } from '../app/paper-credits.js';
import { publicSourceUrl } from '../app/public-feed.js';
import { entryFigures } from '../app/news-figures.js';
import { paperSourcesByRevision, revisionCodeRepositories } from '../app/repository-tracking.js';
import { getEvent, getEvents, listTopics, revisionEvidence, type listItems } from '../app/queries.js';
import { folded } from '../core/search.js';
import { hash } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { displayDigest, paperDigestParts } from '../core/news-digest.js';
import { paperCodeRepositories, trackedRepository } from '../core/paper-code.js';
import { bylineIndex } from '../app/byline-index.js';
import type { TimeEvidence } from '../core/time.js';
import { esc, paperCredits, paragraphs, readingLinks, readingParagraphs, safeLink } from './views.js';
import { displaySources, paperCardSources, stripPaperSourceNotes, trimSourceFooters } from './source-links.js';

type Topic = { id: string; parentId: string; label: string };
type Event = ReturnType<typeof getEvent>;
type Revision = Event['revisions'][number];

export function topicControls(db: DatabaseSync, chosen: string | undefined, allowAll = true) {
  const topics: Topic[] = listTopics(db).map(row => ({
    id: String(row.id), parentId: row.parent_id === null ? '' : String(row.parent_id), label: String(row.label),
  }));
  const selected = topics.find(topic => topic.id === chosen);
  const path = [];
  for (let node = selected; node; node = topics.find(topic => topic.id === node?.parentId)) path.unshift(node.label);

  return '<div class="topic-control" data-topics="' + esc(JSON.stringify(topics)) + '">'
    + '<div class="topic-caption"><span>主题</span>'
    + (allowAll ? '<button type="button" class="topic-clear" data-topic-clear' + (selected ? '' : ' hidden') + '>清除主题</button>' : '')
    + '</div>' + hidden('topicId', selected?.id ?? '')
    + '<details><summary aria-label="主题 · ' + esc(path.join(' / ') || '全部') + '" title="' + esc(path.join(' / ') || '全部') + '">'
    + '<span>' + esc(selected?.label ?? '全部') + '</span></summary>'
    + '<div class="topic-panel"><input type="search" aria-label="查找主题" placeholder="输入主题名称">'
    + '<div class="topic-options"></div><p class="picker-empty muted" role="status" hidden>没有匹配的主题</p></div></details></div>';
}

function object(value: unknown) {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
function array(value: unknown) {
  return Array.isArray(value) ? value : [];
}
function plain(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function originalSummary(revision: Revision) {
  const snapshot = object(revision.snapshot);
  return object(snapshot.summary ?? revision.summary);
}

function reportedCredits(background: Record<string, unknown>) {
  const affiliations = array(background.affiliations).map(plain).filter(Boolean);
  if (typeof background.organization === 'string') affiliations.push(background.organization);
  const authors = array(background.authors).map(author => typeof author === 'string' ? author : plain(object(author).name) || plain(object(author).targetId)).filter(Boolean);
  return { authors, affiliations };
}

function uniqueNames(names: string[]) {
  const seen = new Set<string>();
  return names.map(name => name.trim().replace(/\s+/g, ' ')).filter(name => {
    const key = folded(name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function cardData(db: DatabaseSync, rows: ReturnType<typeof listItems>, events: ReturnType<typeof getEvents>) {
  const ids = rows.map(row => row.revision_id);
  const papers = rows.filter(row => events.get(row.event_id)?.kind === 'paper').map(row => row.revision_id);
  return { edits: readEntryEdits(db, ids), entities: entitiesByRevision(db, ids), figures: entryFigures(db, ids),
    credits: papers.length ? bylineIndex(db).credits : undefined, sources: paperSourcesByRevision(db, papers) };
}

type CardData = ReturnType<typeof cardData>;

function revisionCredits(db: DatabaseSync, event: Event, revision: Revision, draft: EntryDraft,
  awards: ReturnType<typeof verifiedPaperAwards>, batch?: CardData) {
  const summary = originalSummary(revision);
  const reported = reportedCredits(object(summary.background));
  const entities = batch?.entities.get(revision.id) ?? revisionEntities(db, revision.id);
  const signed = event.kind === 'paper' ? (batch?.credits ?? bylineIndex(db).credits).get(revision.id) : undefined;
  const authors = signed?.authors ?? draft.entities?.author ?? (reported.authors.length ? reported.authors : entities.author);
  const affiliations = signed?.affiliations ?? draft.entities?.organization
    ?? (reported.affiliations.length ? reported.affiliations : entities.organization);
  const revisionSummary = object(revision.summary);
  const evidence = signed?.evidence ?? storedPaperAuthorEvidence(revisionSummary.authorEvidence);
  return { authors: uniqueNames(authors), affiliations: uniqueNames(affiliations), reported,
    authorNotes: paperAuthorNotes(event.id, evidence, awards, revisionSummary.authorAwards, signed?.unindexed) };
}

function originalDraft(event: Event, revision: Revision, db?: DatabaseSync, batch?: CardData): EntryDraft {
  const snapshot = object(revision.snapshot);
  const summary = originalSummary(revision);
  const background = object(summary.background);
  const digest = plain(summary.digest) || revision.importedDigest;
  const { authors, affiliations } = reportedCredits(background);
  const verified = array(background.verified).map(author => {
    const item = object(author);
    const works = array(item.works).map(entry => {
      const work = object(entry);
      return plain(work.title) + '（' + plain(work.role) + '）';
    });
    return [plain(item.name), plain(item.organization), ...works].filter(Boolean).join(' · ');
  });
  const paperSources = batch && event.kind === 'paper' ? batch.sources.get(revision.id) ?? [] : undefined;
  const records = paperSources && event.revisions.length > 1
    ? event.evidence.filter(source => paperSources.some(row => row.id === source.id))
    : db ? revisionEvidence(db, event, revision.id) : event.evidence;
  const sources = new Map(records.map(evidence => [evidence.url, evidence.label ?? evidence.source]));
  const references = [
    ...array(summary.results).flatMap(row => array(object(row).references)),
    ...array(background.verified).flatMap(row => [...array(object(row).references),
      ...array(object(row).works).flatMap(work => array(object(work).references))]),
  ];
  for (const row of references) {
    const ref = object(row);
    if (typeof ref.url === 'string' && !sources.has(ref.url)) sources.set(ref.url, plain(ref.source) || '出处');
  }
  for (const row of array(summary.researchLinks)) {
    const ref = object(row);
    if (typeof ref.url === 'string') sources.set(ref.url, plain(ref.label).trim() || plain(ref.title).trim() || sources.get(ref.url) || '');
  }
  for (const row of array(summary.socialSources)) {
    const ref = object(row);
    if (typeof ref.url === 'string' && publicSourceUrl(ref.url) && typeof ref.label === 'string' && ref.label.trim()) {
      sources.set(ref.url, ref.label);
    }
  }
  if (db && event.kind === 'paper') for (const repo of paperSources
    ? paperCodeRepositories(summary, paperSources) : revisionCodeRepositories(db, revision.id, summary)) {
    sources.set(trackedRepository(repo)!.url, '配套代码 · ' + trackedRepository(repo)!.fullName);
  }
  const originalSources = [...sources].map(([url, label]) => ({ label, url }));
  return {
    title: revision.title, topicId: revision.topic_id,
    reasonToRead: trimSourceFooters(plain(snapshot.reasonToRead) || revision.reason_to_read, originalSources),
    sections: {
      background: [plain(background.notes), authors.length ? '署名 ' + authors.join('、') : '',
        affiliations.length ? '论文单位 ' + affiliations.join('、') : digest ? '' : '论文单位待核实。',
        ...(verified.length || digest || background.notes ? verified : ['作者背景待核实。'])].filter(Boolean).join('\n\n'),
      digest: trimSourceFooters(digest, originalSources),
      problem: plain(summary.problem),
      contributions: array(summary.contributions).map(plain).filter(Boolean).join('\n\n'),
      results: array(summary.results).map(result => {
        const entry = object(result);
        return [plain(entry.result), plain(entry.conditions)].filter(Boolean).join(' ');
      }).filter(Boolean).join('\n\n'),
      approach: plain(summary.approach) || plain(summary.change),
      reading: typeof summary.reading === 'string' ? summary.reading : '',
      versionDelta: plain(summary.versionDelta),
    },
    sources: originalSources,
  };
}

export function draftFor(db: DatabaseSync, event: Event, revision: Revision, batch?: CardData) {
  const edited = batch ? batch.edits.get(revision.id) : readEntryEdit(db, revision.id);
  if (!edited) return { draft: originalDraft(event, revision, db, batch), version: 0, actor: '' };
  if (revision.importedDigest && !Object.hasOwn(edited.draft.sections, 'digest')) {
    const original = originalDraft(event, revision, db, batch);
    edited.draft.sections.digest = original.sections.digest;
    const links = new Map(edited.draft.sources.map(source => [source.url, source]));
    for (const source of original.sources) if (!links.has(source.url)) links.set(source.url, source);
    edited.draft.sources = [...links.values()].slice(0, 30);
  }
  return edited;
}

export function saveRevisionSection(db: DatabaseSync, input: unknown) {
  const { eventId, revisionId, version, section, content } = object(input);
  assert(typeof eventId === 'string' && typeof revisionId === 'string', '条目或版本无效');
  assert(typeof section === 'string' && Object.hasOwn(sectionLabels, section), '章节不存在');
  assert(typeof content === 'string', '需要章节正文');
  const event = getEvent(db, eventId);
  const revision = event.revisions.find(item => item.id === revisionId);
  assert(revision, '条目或版本不存在');
  const { draft } = draftFor(db, event, revision);
  const value = content.trim();
  draft.sections[section as Section] = value;
  return { ...saveEntry(db, { eventId, revisionId, version, draft }, 'user'), content: value,
    ...(section === 'reading' ? { html: readingParagraphs(value) } : {}) };
}

const briefingSections: Section[] = ['problem', 'contributions', 'results', 'approach', 'versionDelta'];

function hasStructuredAnalysis(event: Event, revision: Revision, { draft, actor }: ReturnType<typeof draftFor>) {
  const normalize = (text = '') => text.replace(/\s+/g, ' ').trim();
  const briefing = [draft.sections.digest, draft.reasonToRead].map(normalize);
  const addsToBriefing = (section: Section) => {
    const text = normalize(draft.sections[section] ?? '');
    return text !== '' && !briefing.some(brief => brief.includes(text));
  };
  if (briefingSections.some(addsToBriefing)) return true;
  if (!addsToBriefing('background')) return false;
  const background = object(originalSummary(revision).background);
  return array(background.verified).length > 0
    || Boolean(actor && normalize(draft.sections.background) !== normalize(originalDraft(event, revision).sections.background));
}

export function hasReadingDetail(event: Pick<Event, 'kind'>) {
  return event.kind === 'paper';
}

export function abstractPairs(english: string, chinese: string) {
  const pieces = (text: string) => text.trim().split(/\n\s*\n/).filter(Boolean);
  let original = pieces(english);
  const translation = pieces(chinese);
  if (original.length === 1 && translation.length > 1) {
    // arXiv can flatten the English abstract. Rebuild paragraph breaks when sentence counts agree.
    const sentences = (text: string, locale: string) =>
      Array.from(new Intl.Segmenter(locale, { granularity: 'sentence' }).segment(text), item => item.segment);
    const en = sentences(original[0], 'en');
    const lengths = translation.map(text => sentences(text, 'zh-CN').length);
    if (lengths.reduce((total, length) => total + length, 0) === en.length) {
      let offset = 0;
      original = lengths.map(length => {
        const start = offset;
        offset += length;
        return en.slice(start, offset).join('').trim();
      });
    }
  }
  return original.length && original.length === translation.length
    ? original.map((text, index) => ({ english: text, chinese: translation[index] })) : [];
}

const abstractTitle = '原文摘要';

function paperAbstract(db: DatabaseSync, event: Event, revision: Revision, originalId: string, readOnly: boolean) {
  if (event.kind !== 'paper') return '';
  const links = paperLinks(event.id, revision.revision_key);
  const saved = readPaperReading(db, revision.id);
  const metadata = readPaperMetadata(db, event.id, revision.id);
  const summary = originalSummary(revision);
  const abstract = metadata?.abstract || plain(summary.originalAbstract);
  if (!links && !abstract) return '';
  const state = saved?.delayed ? '<p class="muted">部分原文证据暂未取到，系统会自动重试。</p>'
    : !abstract && links ? (readOnly ? '<p>' + safeLink(links.abstract, '在 arXiv 阅读原文摘要') + '</p>'
      : '<p class="muted">正在补充本版本的论文题录与原文出处。</p>') : '';
  const imported = object(summary.abstractTranslation);
  const translation = abstract ? readAbstractTranslation(db, revision.id, abstract)
    || (imported.originalHash === hash(abstract) ? plain(imported.text) : '') : '';
  const pairs = abstract && translation ? abstractPairs(abstract, translation) : [];
  const original = metadata?.title && abstract ? '<p lang="en"><strong>' + esc(metadata.title) + '</strong></p>' : '';
  const body = pairs.length
    ? pairs.map(pair => '<div class="abstract-pair"><p lang="en">' + esc(pair.english)
      + '</p><p lang="zh-CN">' + esc(pair.chinese) + '</p></div>').join('')
    : (abstract ? '<div class="section-text" lang="en">' + paragraphs(abstract) + '</div>' : '')
      + (translation ? '<h4>中文译文</h4><div class="section-text" lang="zh-CN">' + paragraphs(translation) + '</div>' : '');
  return '<section class="entry-section paper-abstract"><h3 id="' + originalId + '">' + abstractTitle + '</h3>'
    + state + original + body + '</section>';
}

function publicLinks(sources: EntryDraft['sources']) {
  return sources.flatMap(source => {
    const url = publicSourceUrl(source.url);
    return url ? [{ ...source, url }] : [];
  });
}

export function readingCards(db: DatabaseSync, rows: ReturnType<typeof listItems>, readOnly = false) {
  const events = getEvents(db, rows.map(row => row.event_id));
  const awards = verifiedPaperAwards(db);
  const batch = cardData(db, rows, events);
  return rows.map(row => {
    const event = events.get(row.event_id)!;
    const revision = event.revisions.find(candidate => candidate.id === row.revision_id);
    assert(revision, 'Missing review revision');
    const prepared = draftFor(db, event, revision, batch);
    const { draft, actor } = prepared;
    const background = object(originalSummary(revision).background);
    const { authors, affiliations, authorNotes } = revisionCredits(db, event, revision, draft, awards, batch);
    const published = revision.published as TimeEvidence;
    const paper = event.kind === 'paper';
    const digest = displayDigest(draft.sections.digest ?? '', published, event.kind, affiliations);
    const paperCopy = paper ? paperDigestParts(stripPaperSourceNotes(digest)) : null;
    const cardBackground = actor
      ? stripPaperSourceNotes(draft.sections.background ?? '')
      : paperCopy?.background || stripPaperSourceNotes(plain(background.notes))
        || (array(background.verified).length ? stripPaperSourceNotes(draft.sections.background) : '');
    const sections: Section[] = actor || array(background.verified).length
      ? ['background', ...briefingSections] : briefingSections;
    const blocks: { label?: string; text: string; background?: boolean }[] = digest
      ? paperCopy ? [
        { label: '作者背景', text: cardBackground, background: true },
        { label: '工作介绍', text: paperCopy.work },
      ].filter(block => block.text) : [{ text: digest }]
      : sections.filter(section => draft.sections[section])
        .map(section => ({ label: sectionLabels[section], text: draft.sections[section], background: paper && section === 'background' }));
    if (!draft.sections.digest && draft.reasonToRead && !blocks.some(block => block.text.includes(draft.reasonToRead))) {
      blocks.splice(blocks[0]?.background ? 1 : 0, 0, { text: draft.reasonToRead });
    }
    const title = newsTitle(draft.title, event.kind);
    const sources = displaySources(readOnly ? publicLinks(draft.sources) : draft.sources, { id: event.id, title, evidence: event.evidence });
    return {
      ...row, title, kind: event.kind, published, blocks, figure: batch.figures.get(row.revision_id), hasDetail: hasReadingDetail(event),
      sources: paper ? paperCardSources(sources, event.id, revision.revision_key) : sources,
      authors, affiliations, authorNotes,
      projectOrganizations: !paper && !affiliations.length ? verifiedProjectOrganizations(event.evidence) : [],
    };
  });
}

const hidden = (name: string, value: string | number) => '<input type="hidden" name="' + name + '" value="' + esc(value) + '">';
export function archiveActions(revision: Revision) {
  const actions = revision.state === 'archived'
    ? '<button class="secondary" type="submit" value="restore">取消归档</button>'
      + '<button class="secondary danger" type="submit" value="delete">删除条目</button>'
    : '<button class="secondary" type="submit" value="archive">归档</button>';
  return '<form class="archive-actions inline-form" data-review="detail">'
    + '<input type="hidden" name="reviewItem" value="' + esc(revision.item_id) + '" data-version="' + revision.state_version + '">'
    + actions + '<p class="status" role="status"></p></form>';
}

export function revisionWorkspace(db: DatabaseSync, event: Event, revision: Revision, prepared: ReturnType<typeof draftFor>, latest: boolean, readOnly = false) {
  const { draft, version, actor } = prepared;
  const eventId = String(event.id);
  const states: Record<string, string> = { archived: '已归档', pending: '未归档', skipped: '未归档' };
  const state = states[revision.state] ?? revision.state;
  const idField = () => hidden('eventId', eventId) + hidden('revisionId', revision.id);
  const sectionId = (key: string) => 'section-' + esc(revision.id) + '-' + key;
  const abstractSection = paperAbstract(db, event, revision, sectionId('original'), readOnly);
  const credits = event.kind === 'paper' ? revisionCredits(db, event, revision, draft, verifiedPaperAwards(db)) : null;
  const paperMetadata = credits ? paperCredits(credits.authors, credits.affiliations, credits.authorNotes, 'detail') : '';
  // The unedited draft synthesizes these two lines from the same metadata shown with the background.
  const generatedByline = credits && !actor ? new Set([
    '署名 ' + credits.reported.authors.join('、'), '论文单位 ' + credits.reported.affiliations.join('、'),
  ]) : null;
  const sectionText = (key: Section) => key === 'background' && generatedByline
    ? draft.sections[key].split(/\n\s*\n/).filter(text => !generatedByline.has(text)).join('\n\n') : draft.sections[key];
  const structured = hasStructuredAnalysis(event, revision, prepared);
  const sectionOrder = Object.keys(sectionLabels) as Section[];
  const sections = (credits ? ['background', 'problem', ...sectionOrder.filter(key => key !== 'background' && key !== 'problem')] as Section[] : sectionOrder)
    .filter(key => sectionText(key)?.trim()
    && (key !== 'digest' || !structured) && (key !== 'reading' || !credits));
  const sectionTitle = (key: Section) => key === 'digest' ? '研究速览' : sectionLabels[key];
  const originalLabels = credits && actor ? new Map(originalDraft(event, revision, db).sources.map(source => [source.url, source.label])) : null;
  const references = credits ? [...draft.sources, ...readingLinks(draft.sections.reading ?? '')] : draft.sources;
  const sources = displaySources((readOnly ? publicLinks(references) : references).map(source => !source.label.trim() || /^(?:核验材料|出处)$/.test(source.label.trim())
    ? { ...source, label: originalLabels?.get(source.url) || source.label } : source),
    { id: event.id, title: newsTitle(draft.title, event.kind), evidence: event.evidence })
    .filter(source => !credits || !/^https:\/\/(?:www\.)?papers\.cool\/arxiv\//.test(source.url));
  const sourceTitle = credits ? '相关资料' : '出处';
  const outlineLink = (key: string, label: string) => '<li><a href="#' + sectionId(key) + '">' + esc(label) + '</a></li>';
  const folder = (label: string, items: string) => items
    ? '<details open><summary>' + label + '</summary><ul>' + items + '</ul></details>' : '';
  const reviewLinks = sections.filter(key => key !== 'reading').map(key => outlineLink(key, sectionTitle(key))).join('');
  const materialLinks = [
    sections.includes('reading') ? outlineLink('reading', sectionTitle('reading')) : '',
    abstractSection ? outlineLink('original', abstractTitle) : '',
    sources.length ? outlineLink('sources', sourceTitle) : '',
  ].join('');
  const outline = reviewLinks || materialLinks ? '<nav class="entry-outline" aria-label="本版本章节">'
    + folder(event.kind === 'paper' ? '论文评读' : '条目分析', reviewLinks) + folder('资料与核验', materialLinks) + '</nav>' : '';
  const snapshot = object(revision.snapshot);
  const verification = snapshot.verification === 'queued' ? '<p class="muted">作者背景正在后台核验。</p>'
    : snapshot.verification === 'pending' ? '<p class="muted">部分作者背景有待核验。</p>' : '';
  const attribution = paperMetadata + verification;
  const backgroundHasAttribution = Boolean(credits && sections.includes('background'));
  const renderSection = (key: Section) =>
    '<section class="entry-section" data-section="' + key + '"><div class="section-heading"><h3 id="' + sectionId(key) + '">' + sectionTitle(key) + '</h3>'
    + (readOnly ? '' : '<details class="section-menu"><summary aria-label="' + esc(sectionTitle(key)) + '操作" title="本节操作"></summary>'
    + '<div class="section-options"><button class="secondary section-edit" type="button">编辑本节</button>'
    + '<button class="secondary section-comment" type="button" data-section="' + key + '" aria-expanded="false">评论本节</button></div></details>') + '</div>'
    + (key === 'background' && backgroundHasAttribution && attribution ? '<div class="paper-attribution">' + attribution + '</div>' : '')
    + '<div class="section-text">' + (key === 'reading' ? readingParagraphs(sectionText(key)) : paragraphs(sectionText(key))) + '</div>'
    + (readOnly ? '' : '<form class="section-editor" data-entry-form="section" hidden>' + idField() + hidden('version', version) + hidden('section', key)
    + '<textarea name="content" aria-label="' + sectionTitle(key) + '" rows="5" maxlength="24000">' + esc(draft.sections[key]) + '</textarea>'
    + '<p class="muted math-hint">LaTeX 行内 <code>$…$</code>，独立成行 <code>$$…$$</code></p>'
    + (key === 'reading' ? '<p class="muted math-hint">原文出处使用 <code>[图表或章节](https://…)</code></p>' : '')
    + '<div class="section-actions"><button type="submit">保存本节</button><button type="button" class="secondary" data-edit-cancel>取消</button></div>'
    + '<p role="status"></p></form>') + '</section>';
  const textarea = (label: string, name: string, value: string, rows = 4, attributes = '') =>
    '<label>' + esc(label) + '<textarea name="' + name + '" rows="' + rows + '"' + attributes + '>' + esc(value) + '</textarea></label>';
  const previousComments = (readOnly ? [] : listComments(db, revision.id)).map(comment => {
    const section = String(comment.section);
    return '<article class="comment" data-comment-section="' + esc(section) + '"><strong>'
      + esc(sectionTitle(section as Section) ?? '整条') + '</strong>'
      + (comment.quote ? '<blockquote>' + esc(comment.quote) + '</blockquote>' : '')
      + '<p>' + esc(comment.body) + '</p><time datetime="' + esc(comment.created_at_utc) + '">' + esc(comment.created_at_utc) + '</time></article>';
  }).join('');
  const commentOptions = sections.map(key => '<option value="' + key + '">' + sectionTitle(key) + '</option>').join('');
  const comments = readOnly ? '' : '<aside class="comments comment-drawer" aria-label="评论" hidden>'
    + '<div class="drawer-heading"><h3>评论</h3><button type="button" class="secondary" data-close-comments>关闭</button></div>'
    + '<form data-entry-form="comment">'
    + idField() + '<label>位置<select name="section"><option value="entry">整条</option>' + commentOptions + '</select></label>'
    + textarea('引用（可选）', 'quote', '', 2, ' maxlength="1000"')
    + textarea('评论内容', 'body', '', 3, ' maxlength="4000" required')
    + '<button type="submit">发布评论</button><p role="status"></p></form>'
    + '<div class="comment-list" data-comment-list>' + previousComments + '<p class="muted" data-no-comments>暂无评论。</p></div></aside>';
  const overviewText = (value: string) => value.replace(/\s+/g, ' ').trim();
  const overviewExcerpt = overviewText(draft.reasonToRead).replace(/(?:\.{3}|…)+$/, '').trimEnd();
  const repeatsDigest = event.kind === 'paper' && sections.includes('digest') && overviewExcerpt
    && overviewText(draft.sections.digest).startsWith(overviewExcerpt);
  const resultsLink = sections.includes('results') ? '<a href="#' + sectionId('results') + '">'
    + (credits ? '看结果与边界' : '看实验结果') + '</a>' : '';
  const hasOverview = Boolean(draft.reasonToRead && !repeatsDigest);
  const takeaway = credits && hasOverview ? '<section class="paper-takeaway"><div class="section-heading">'
    + '<h3>阅读重点</h3>' + resultsLink + '</div><p>' + esc(draft.reasonToRead) + '</p></section>' : '';
  const overview = !credits && hasOverview ? '<div class="reading-overview"><div><strong>阅读重点</strong>'
    + '<p>' + esc(draft.reasonToRead) + '</p></div>' + resultsLink + '</div>' : '';
  const introduction = takeaway + (backgroundHasAttribution ? '' : attribution) + overview;
  const parts = sections.map(renderSection).join('');
  const paperReview = originalSummary(revision).reviewDepth === 'full'
    || Boolean(draft.sections.reading?.trim() && briefingSections.every(key => key === 'versionDelta' || draft.sections[key]?.trim()));
  return '<article class="card revision' + (credits ? ' paper-revision' : '') + '"><header class="revision-header"><div class="revision-meta"><h2>'
    + (credits ? (paperReview ? '论文详读' : '论文简报') : '条目详情') + (readOnly ? '' : ' · ' + state) + '</h2>'
    + (readOnly ? '' : '<p class="muted" data-editor-version' + (actor ? '' : ' hidden') + '>'
    + (actor ? (actor === 'codex' ? 'Codex 整理' : '用户编辑') : '') + '</p>') + '</div>'
    + (readOnly ? '' : '<div class="section-actions">' + (latest ? '' : archiveActions(revision))
    + '<button type="button" class="secondary section-comment" data-section="entry" aria-expanded="false">评论</button></div>') + '</header>'
    + '<div class="revision-layout' + (outline ? ' has-outline' : '') + '">' + outline
    + '<div class="revision-content">' + introduction + parts
    + abstractSection + (snapshot.note ? '<p><strong>归档备注</strong> ' + esc(snapshot.note) + '</p>' : '')
    + (sources.length ? '<section class="entry-section' + (credits ? ' paper-resources' : '') + '"><h3 id="' + sectionId('sources') + '">' + sourceTitle + '</h3><ul>'
      + sources.map(source => '<li>' + safeLink(source.url, source.label) + '</li>').join('') + '</ul></section>' : '')
    + '</div></div>' + comments + '</article>';
}

export const workspaceClient = String.raw`
function selectedTrackingTags(input) {
  return new Set(new FormData(input.form).getAll('category').map(name => name.toLowerCase()));
}

const trackingTagChoices = [...(document.getElementById('tracking-tag-names')?.content.querySelectorAll('button') ?? [])];
const trackingTagName = option => option.dataset.trackingTagOption;
const trackingTagKey = value => value.normalize('NFKC').trim().toLowerCase();

function updateTrackingTagSuggestions(input) {
  const query = trackingTagKey(input.value.split(/[,，]/).at(-1));
  const selected = selectedTrackingTags(input);
  const matches = trackingTagChoices.filter(option => {
    const name = trackingTagKey(trackingTagName(option));
    return !selected.has(name) && (name.includes(query) || trackingTagKey(option.textContent).includes(query));
  });
  input.closest('[data-tracking-tag-add]').querySelector('[data-tracking-tag-options]')
    .replaceChildren(...matches.map(option => option.cloneNode(true)));
}

function appendTrackingTag(input, name, label, persisted) {
  const group = input.closest('[data-tracking-tags]');
  const add = input.closest('[data-tracking-tag-add]');
  const chip = document.getElementById('tracking-tag-chip').content.firstElementChild.cloneNode(true);
  chip.querySelector('input').value = name;
  chip.querySelector('span').textContent = label;
  chip.querySelector('button').setAttribute('aria-label', '移除' + group.dataset.trackingTags + ' ' + label);
  chip.toggleAttribute('data-persisted-tracking-tag', persisted);
  add.before(chip);
}

function addTrackingTags(input, value) {
  const selected = selectedTrackingTags(input);
  const additions = [];
  for (const piece of value.split(/[,，]/)) {
    const typed = piece.normalize('NFKC').trim();
    if (!typed) continue;
    const key = trackingTagKey(typed);
    const option = trackingTagChoices.find(choice =>
      trackingTagKey(trackingTagName(choice)) === key || trackingTagKey(choice.textContent) === key);
    const name = option ? trackingTagName(option) : typed;
    if (selected.has(trackingTagKey(name))) continue;
    additions.push({ name, label: option?.textContent ?? name });
    selected.add(trackingTagKey(name));
  }
  if (!additions.length) return;

  const typed = input.value;
  const finish = () => {
    if (input.value === typed) input.value = '';
    updateTrackingTagSuggestions(input);
    if (input.closest('[data-tracking-tag-add]').open && document.activeElement === document.body) {
      input.focus({ preventScroll: true });
    }
  };
  if (!input.form.elements.namedItem('version')) {
    input.form.dataset.unsaved = '';
    for (const { name, label } of additions) appendTrackingTag(input, name, label, false);
    finish();
    input.focus({ preventScroll: true });
    return;
  }

  void updateTrackingTags(input.form, 'add', { values: additions.map(item => item.name) }, (result, badges) => {
    const created = new Set(result.added);
    for (const badge of badges?.children ?? []) {
      const name = badge.dataset.trackingTagKey;
      if (!created.has(name)) continue;
      appendTrackingTag(input, name, badge.textContent, true);
      if (!trackingTagChoices.some(option => trackingTagKey(trackingTagName(option)) === trackingTagKey(name))) {
        const option = document.createElement('button');
        option.type = 'button';
        option.dataset.trackingTagOption = name;
        const wrapper = badges.cloneNode(false);
        wrapper.append(badge.cloneNode(true));
        option.append(wrapper);
        trackingTagChoices.push(option);
      }
    }
    finish();
  });
}

function removeTrackingTag(button) {
  const chip = button.closest('.label-chip-group');
  const picker = button.closest('[data-tracking-tags]').querySelector('[data-tracking-tag-add] > summary');
  if (!chip.hasAttribute('data-persisted-tracking-tag')) {
    button.form.dataset.unsaved = '';
    chip.remove();
    picker.focus({ preventScroll: true });
    return;
  }

  const restoreFocus = document.activeElement === button;
  void updateTrackingTags(button.form, 'remove', { category: chip.querySelector('input[name=category]').value }, () => {
    chip.remove();
    if (restoreFocus && document.activeElement === document.body) picker.focus({ preventScroll: true });
  });
}

async function updateTrackingTags(form, action, change, onSaved) {
  const section = form.closest('.listing-column');
  if (section.dataset.saving) return;
  const status = form.querySelector('[data-settings-status]');
  const version = form.elements.namedItem('version');
  const scope = new URL(form.getAttribute('action'), location.href).searchParams.get('tab');
  const focused = document.activeElement;
  const controls = [...form.querySelectorAll('[data-remove-tracking-tag], [data-tracking-tag-option], [data-add-tracking-tag]')]
    .filter(control => !control.disabled);
  const verb = action === 'add' ? '添加' : '移除';
  section.dataset.saving = '1';
  for (const control of controls) control.disabled = true;
  status.removeAttribute('data-error');
  status.textContent = '正在' + verb + '…';
  try {
    const response = await fetch('/api/settings/tracking-tags/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ scope, id: form.elements.namedItem('id').value, version: version.value, ...change }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '标签' + verb + '失败，请重试。');
    if (signal.aborted || !form.isConnected) return;
    version.value = result.version;
    const summary = form.closest('.settings-row').querySelector(':scope > summary');
    const previous = summary.querySelector(':scope > .repository-badges');
    const badges = new DOMParser().parseFromString(result.badges, 'text/html').body.firstElementChild;
    if (previous && badges) previous.replaceWith(badges);
    else if (previous) previous.remove();
    else if (badges) summary.querySelector('strong').after(badges);
    onSaved(result, badges);
    status.textContent = '已' + verb;
  } catch (error) {
    if (signal.aborted) return;
    status.dataset.error = '';
    status.textContent = error instanceof TypeError ? '暂时无法确认' + verb + '结果，请刷新后查看。' : error.message;
  } finally {
    for (const control of controls) control.disabled = false;
    delete section.dataset.saving;
    if (controls.includes(focused) && focused.isConnected && document.activeElement === document.body) focused.focus({ preventScroll: true });
  }
}

onPage(document, 'input', event => {
  if (event.target.matches('[data-tracking-tag-input]')) updateTrackingTagSuggestions(event.target);
});
onPage(document, 'click', event => {
  const active = document.querySelector('[data-tracking-tag-add][open]');
  if (active && !active.contains(event.target)) active.open = false;
  const picker = event.target.closest('[data-tracking-tag-add]');
  if (picker) {
    const input = picker.querySelector('[data-tracking-tag-input]');
    if (!picker.open && event.target.closest('summary')) {
      updateTrackingTagSuggestions(input);
      requestAnimationFrame(() => { if (picker.open) input.focus({ preventScroll: true }); });
    }
    const option = event.target.closest('[data-tracking-tag-option]');
    if (option || event.target.closest('[data-add-tracking-tag]'))
      addTrackingTags(input, option ? trackingTagName(option) : input.value);
  }
  const remove = event.target.closest('[data-remove-tracking-tag]');
  if (remove) removeTrackingTag(remove);
});
onPage(document, 'keydown', event => {
  const picker = event.target.closest('[data-tracking-tag-add][open]');
  if (!picker || event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    picker.open = false;
    picker.querySelector('summary').focus();
  } else if (event.key === 'Enter' && event.target.matches('[data-tracking-tag-input]')) {
    event.preventDefault();
    addTrackingTags(event.target, event.target.value);
  }
});

onPage(document, 'submit', event => {
  const confirmation = event.submitter?.dataset.confirmRemove;
  if (confirmation && !window.confirm(confirmation)) event.preventDefault();
});

// Keep unsaved controls in this page only. A direction can contain several independent forms.
function markSettingsDraft(event) {
  const form = event.target.form;
  if (form?.matches('[data-settings-save]:not([data-model-settings])')) form.dataset.unsaved = '';
}
onPage(document, 'input', markSettingsDraft);
onPage(document, 'change', markSettingsDraft);

function retainSettingsDrafts(section, replacement, submitted) {
  const key = form => form.elements.namedItem('id')?.value
    ? 'edit:' + form.elements.namedItem('id').value
    : 'add:' + (form.elements.namedItem('directionId')?.value ?? '');
  const incoming = new Map([...replacement.querySelectorAll('[data-settings-save]')].map(form => [key(form), form]));
  for (const draft of section.querySelectorAll('[data-settings-save][data-unsaved]')) {
    if (draft === submitted) continue;
    const next = incoming.get(key(draft));
    const changed = !next || next.elements.namedItem('version')?.value !== draft.elements.namedItem('version')?.value;
    const original = draft.closest('details');
    if (next) {
      const owner = next.closest('details');
      if (owner && original?.open) owner.open = true;
      // Retain the original version so an older draft cannot overwrite a concurrent edit.
      next.replaceWith(draft);
    } else {
      const orphan = document.createElement('details');
      const title = document.createElement('summary');
      title.textContent = original?.querySelector('summary strong')?.textContent ?? '未保存的输入';
      orphan.className = 'settings-row';
      orphan.open = true;
      for (const button of draft.querySelectorAll('button')) button.disabled = true;
      orphan.append(title, draft);
      replacement.prepend(orphan);
    }
    const status = draft.querySelector('[data-settings-status]');
    if (status) {
      status.toggleAttribute('data-error', changed);
      status.textContent = changed ? '此项已更新或移除。你的输入已保留，请先复制再刷新。' : '尚未保存';
    }
  }
}

onPage(document, 'submit', async event => {
  const form = event.target;
  if (event.defaultPrevented || !form.matches('[data-settings-save]')) return;
  event.preventDefault();
  const section = form.closest('.listing-column');
  if (section.dataset.saving) return;
  const button = event.submitter;
  const row = form.closest('.settings-row, .settings-candidate') ?? form.closest('details');
  const restoreFocus = document.activeElement === button;
  const data = new URLSearchParams(button ? new FormData(form, button) : new FormData(form));
  const status = form.querySelector('[data-settings-status]') ?? form.appendChild(document.createElement('span'));
  status.classList.add('repository-save-status');
  status.setAttribute('role', 'status');
  status.removeAttribute('data-error');
  status.textContent = form.hasAttribute('data-paper-topic') && !['remove', 'disable'].includes(data.get('action')) ? '正在验证关键词…' : '正在保存…';
  section.dataset.saving = '1';
  if (button) button.disabled = true;
  try {
    const response = await fetch(form.getAttribute('action'), { method: 'POST', body: data, signal });
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (signal.aborted || !section.isConnected) return;
    if (!response.ok) {
      status.dataset.error = '';
      status.textContent = page.querySelector('[role=alert]')?.textContent || '保存失败，请重试。';
      return;
    }
    const replacement = page.querySelector('.listing-column');
    if (!replacement) throw new Error('Missing settings panel');
    const anchor = [row, row?.nextElementSibling, row?.previousElementSibling].find(item => item?.id && page.getElementById(item.id));
    const top = anchor?.getBoundingClientRect().top;
    const scroll = window.scrollY;
    const saved = row?.id ? page.getElementById(row.id) : null;
    if (row?.matches('.settings-row') && saved) saved.open = row.open;
    const focusSaved = restoreFocus && document.activeElement === document.body;
    const editing = section.querySelector('form[data-unsaved] :focus');
    retainSettingsDrafts(section, replacement, form);
    if (section.hasAttribute('data-watch-settings') && response.redirected) history.replaceState(history.state, '', response.url);
    section.replaceWith(replacement);
    if (anchor) window.scrollBy(0, document.getElementById(anchor.id).getBoundingClientRect().top - top);
    else window.scrollTo(0, scroll);
    mountPage();
    if (editing?.isConnected) editing.focus({ preventScroll: true });
    if (focusSaved) {
      const control = saved?.querySelector('button[type=submit]:not(.danger)')
        ?? (anchor ? document.getElementById(anchor.id)?.querySelector('summary, button') : replacement.querySelector('h2'));
      if (control) {
        if (control.matches('h2')) control.tabIndex = -1;
        control.focus({ preventScroll: true });
      }
    }
  } catch {
    if (!signal.aborted) {
      status.dataset.error = '';
      status.textContent = '暂时无法确认保存结果，请刷新后查看。';
    }
  } finally {
    if (button) button.disabled = false;
    delete section.dataset.saving;
    if (restoreFocus && form.isConnected && document.activeElement === document.body) button.focus({ preventScroll: true });
  }
});

onPage(document, 'submit', async event => {
  const form = event.target;
  if (event.defaultPrevented || !form.matches('[data-manual-prepare], [data-manual-confirm]')) return;
  event.preventDefault();
  const button = event.submitter ?? form.querySelector('button[type=submit]');
  if (button.disabled) return;
  const confirming = form.hasAttribute('data-manual-confirm');
  const status = form.querySelector('[role=status]') ?? form.appendChild(document.createElement('p'));
  status.setAttribute('role', 'status');
  status.textContent = confirming ? '正在归档…' : '正在读取来源并生成草稿…';
  const data = new URLSearchParams(new FormData(form));
  button.disabled = true;
  try {
    const response = await fetch(form.getAttribute('action'), {
      method: 'POST', body: data, signal, headers: { Accept: confirming ? 'application/json' : 'text/html' },
    });
    if (response.ok && confirming) {
      const { location: destination } = await response.json();
      if (!signal.aborted) location.assign(destination);
      return;
    }
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (signal.aborted || !form.isConnected) return;
    if (!response.ok) {
      status.textContent = page.querySelector('[role=alert]')?.textContent || '提交失败，请重试。';
      return;
    }
    const current = form.closest('.manual-archive-card');
    const next = page.querySelector('.manual-archive-card');
    if (!next) throw new Error('Missing archive draft');
    const top = current.getBoundingClientRect().top;
    current.replaceWith(next);
    window.scrollBy(0, next.getBoundingClientRect().top - top);
    mountPage();
    next.tabIndex = -1;
    next.focus({ preventScroll: true });
  } catch {
    if (!signal.aborted) status.textContent = '暂时无法确认提交结果，请刷新后查看。';
  } finally {
    button.disabled = false;
  }
});

const modelForm = document.querySelector('[data-model-settings]');
if (modelForm) {
  const provider = modelForm.elements.provider;
  const model = modelForm.elements.model;
  const base = modelForm.elements.baseUrl;
  const key = modelForm.elements.apiKey;
  const keyStatus = modelForm.querySelector('[data-model-key-status]');
  const profiles = JSON.parse(modelForm.querySelector('[data-model-profiles]').dataset.modelProfiles);
  const test = modelForm.querySelector('[data-model-test]');
  const result = modelForm.querySelector('[data-model-status]');
  function showCredentialState() {
    const normalized = URL.parse(base.value.trim())?.href.replace(/\/+$/, '');
    const configured = profiles.find(profile => profile.provider === provider.value &&
      (provider.value !== 'openai-compatible' || profile.baseUrl === normalized));
    const hasKey = configured?.hasKey === true;
    keyStatus.hidden = !hasKey;
    key.placeholder = hasKey ? '••••••••' : '';
  }
  function showProviderFields() {
    const codex = provider.value === 'codex';
    const custom = provider.value === 'openai-compatible';
    for (const row of modelForm.querySelectorAll('[data-model-api]')) row.hidden = codex;
    modelForm.querySelector('[data-model-base]').hidden = !custom;
    model.required = base.required = custom;
    base.disabled = !custom;
    model.placeholder = provider.value === 'deepseek' ? 'deepseek-flash' : '';
    test.hidden = codex;
    showCredentialState();
  }
  provider.addEventListener('change', () => {
    const configured = profiles.find(profile => profile.provider === provider.value);
    model.value = configured?.model ?? '';
    base.value = configured?.baseUrl ?? '';
    modelForm.elements.jsonMode.value = configured?.jsonMode ?? 'object';
    key.value = '';
    result.textContent = '';
    showProviderFields();
  });
  base.addEventListener('input', showCredentialState);
  showProviderFields();
  modelForm.addEventListener('submit', async event => {
    if (event.submitter !== test) return;
    event.preventDefault();
    const body = new URLSearchParams(new FormData(modelForm));
    body.set('action', 'test');
    test.disabled = true;
    result.textContent = '正在测试连接…';
    try {
      const response = await fetch(modelForm.getAttribute('action'), { method: 'POST', headers: { Accept: 'application/json' }, body });
      const data = await response.json();
      if (result.textContent) result.textContent = response.ok ? data.message : data.error;
    } catch {
      if (result.textContent) result.textContent = '连接测试未完成，请重试。';
    } finally { test.disabled = false; }
  });
}

const watchSettings = document.querySelector('[data-watch-settings]');
if (watchSettings) {
  const links = [...watchSettings.querySelectorAll('[data-watch-view]')];
  const panels = [...watchSettings.querySelectorAll('[data-watch-panel]')];
  const viewField = watchSettings.querySelector('.settings-search [name=view]');
  const clearSearch = watchSettings.querySelector('[data-watch-clear]');
  function updateWatchForm(form) {
    const kind = form.elements.namedItem('kind');
    const organization = kind && kind.value !== 'person';
    const arxiv = form.elements.namedItem('arxivEnabled');
    form.classList.toggle('watch-form-organization', Boolean(organization));
    if (arxiv) arxiv.disabled = Boolean(organization);
    for (const input of form.querySelectorAll('[data-watch-paper-proof] input')) input.disabled = !arxiv?.checked || arxiv.disabled;
  }
  for (const form of watchSettings.querySelectorAll('[data-watch-form]')) updateWatchForm(form);
  watchSettings.addEventListener('change', event => {
    const field = event.target;
    if (field.matches('[name=arxivEnabled], [name=kind]') && field.form?.hasAttribute('data-watch-form')) updateWatchForm(field.form);
  });

  function showWatchView() {
    const pending = new URLSearchParams(location.search).get('view') === 'candidates';
    const current = pending ? 'candidates' : 'following';
    for (const link of links) {
      if (link.dataset.watchView === current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    for (const panel of panels) panel.hidden = panel.dataset.watchPanel !== current;
    viewField.disabled = !pending;
    if (clearSearch) clearSearch.href = '/configure?tab=watch' + (pending ? '&view=candidates' : '');
  }

  for (const link of links) link.addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (link.getAttribute('aria-current') === 'page') return;
    history.pushState(null, '', link.href);
    showWatchView();
  });
  onPage(window, 'popstate', showWatchView);
}

const sharedFilters = document.querySelector('[data-shared-filters]');
if (sharedFilters) {
  const more = sharedFilters.querySelector('.filter-more');
  const tags = sharedFilters.querySelector('.tag-filter');
  const toggle = sharedFilters.querySelector('.filter-toggle');
  const selected = sharedFilters.querySelector('.selected-filters');
  const sections = sharedFilters.querySelectorAll('.filter-kind, .filter-actions, .tag-filter, .filter-more');
  toggle.setAttribute('aria-controls', [...sections].map((section, index) => section.id ||= 'filter-section-' + index).join(' '));
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
    syncListLinks();
  });
  function syncCompactFilters(query) {
    const labels = query.getAll('label');
    const count = labels.length + ['kind', 'topicId', 'organization', 'author', 'project', 'from', 'through'].filter(key => query.has(key)).length;
    toggle.textContent = (toggle.getAttribute('aria-expanded') === 'true' ? '收起' : '筛选') + (count ? '（' + count + '）' : '');
    if (labels.length === selected.childElementCount && labels.every((label, index) => selected.children[index].value === label)) return;
    selected.replaceChildren(...labels.map(label => {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.value = label;
      remove.className = 'secondary';
      remove.setAttribute('aria-label', '取消标签筛选 ' + label);
      remove.textContent = label + ' ×';
      remove.addEventListener('click', () => {
        const input = [...tags.querySelectorAll('input[name="label"]')].find(option => option.value === label);
        if (input) input.click();
      });
      return remove;
    }));
  }
  const listPaths = new Set(['/inbox', '/history', '/archive']);
  const links = [...document.querySelectorAll('.site-nav a, [data-filter-destination]')]
    .filter(link => listPaths.has(new URL(link.href).pathname));
  sharedFilters.addEventListener('formdata', ({ formData }) => {
    formData.set('filterPanel', more.open ? 'open' : 'closed');
    formData.set('labelPanel', tags && !tags.hidden ? 'open' : 'closed');
    const project = sharedFilters.elements.project;
    if (project.value && project.selectedOptions[0]?.disabled) formData.set('project', project.value);
    const months = Number(formData.get('months'));
    if (!Number.isSafeInteger(months) || months < 1) formData.delete('months');
  });
  function syncListLinks() {
    const query = new URLSearchParams();
    for (const [name, value] of new FormData(sharedFilters)) {
      if (value.trim()) query.append(name, value);
    }
    syncCompactFilters(query);
    for (const link of links) {
      const url = new URL(link.href);
      url.search = query.toString();
      link.href = url.href;
    }
  }
  sharedFilters.addEventListener('input', syncListLinks);
  sharedFilters.addEventListener('change', syncListLinks);
  more.addEventListener('toggle', syncListLinks);
  tags?.addEventListener('change', event => {
    if (event.target.matches('input[name="label"]')) sharedFilters.requestSubmit();
  });
  if (tags) onPage(document, 'click', event => {
    const link = event.target.closest('[data-archive-label]');
    if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const option = [...tags.querySelectorAll('input[name="label"]')].find(input => input.value === link.dataset.archiveLabel);
    if (!option) return;
    event.preventDefault();
    option.checked = true;
    sharedFilters.requestSubmit();
  });
  onPage(window, 'pageshow', syncListLinks);
  syncListLinks();
}

function setupPicker(control, details) {
  const summary = details.querySelector('summary');
  function close() {
    details.open = false;
    summary.focus({ preventScroll: true });
  }
  onPage(document, 'click', event => {
    if (details.open && !event.composedPath().includes(control)) details.open = false;
  });
  control.addEventListener('keydown', event => {
    if (details.open && event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  });
  return close;
}

const pickerKey = value => value.normalize('NFKC').trim().toLowerCase();

function pickerSearch(details, render) {
  const search = details.querySelector('input[type=search]');
  search.addEventListener('input', () => render(pickerKey(search.value)));
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    const choices = render(pickerKey(search.value));
    if (choices.length === 1) choices[0].click();
    else choices[0]?.focus();
  });
  details.addEventListener('toggle', () => {
    if (details.open) {
      search.value = '';
      render('');
    }
  });
}

function pickerChoice(label, select) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary picker-choice';
  button.textContent = label;
  button.addEventListener('click', select);
  return button;
}

for (const control of document.querySelectorAll('[data-filter-picker]')) {
  const select = control.querySelector('select');
  const details = control.querySelector('details');
  const summary = details.querySelector('summary');
  const empty = details.querySelector('.picker-empty');
  const close = setupPicker(control, details);

  function updateLabel() {
    const label = select.selectedOptions[0]?.textContent ?? '全部';
    summary.firstElementChild.textContent = label;
    summary.setAttribute('aria-label', control.dataset.filterPicker + ' · ' + label);
  }

  const choices = [...select.options].filter(option => !option.disabled).map(option => ({
    option,
    button: pickerChoice(option.textContent, () => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      updateLabel();
      close();
    }),
  }));
  details.querySelector('.picker-options').append(...choices.map(choice => choice.button));
  pickerSearch(details, query => {
    const shown = [];
    for (const { button, option } of choices) {
      button.hidden = Boolean(query && (!option.value || !pickerKey(option.textContent).includes(query)));
      button.setAttribute('aria-pressed', String(option.selected));
      if (!button.hidden) shown.push(button);
    }
    empty.hidden = shown.length > 0;
    return shown;
  });
  updateLabel();
  select.hidden = true;
  details.hidden = false;
}

for (const control of document.querySelectorAll('.topic-control[data-topics]')) {
  const nodes = JSON.parse(control.dataset.topics);
  const byId = new Map(nodes.map(node => [node.id, node]));
  const groups = new Map();
  for (const node of nodes) {
    if (!groups.has(node.parentId)) groups.set(node.parentId, []);
    groups.get(node.parentId).push(node);
  }
  const input = control.querySelector('input[name=topicId]');
  const clear = control.querySelector('[data-topic-clear]');
  const details = control.querySelector('details');
  const summary = details.querySelector('summary');
  const empty = details.querySelector('.picker-empty');
  const close = setupPicker(control, details);
  const rows = new Map();
  let previousExpansion;

  function parents(node) {
    const path = [];
    for (let parent = byId.get(node?.parentId); parent; parent = byId.get(parent.parentId)) path.unshift(parent);
    return path;
  }

  function updateSelection() {
    const node = byId.get(input.value);
    if (clear) clear.hidden = !node;
    summary.firstElementChild.textContent = node?.label ?? '全部';
    summary.title = node ? [...parents(node), node].map(part => part.label).join(' / ') : '全部';
    summary.setAttribute('aria-label', '主题 · ' + summary.title);
    for (const [id, entry] of rows) entry.choice.setAttribute('aria-pressed', String(id === input.value));
  }

  function select(id) {
    input.value = id;
    updateSelection();
    input.dispatchEvent(new Event('change', { bubbles: true }));
    close();
  }

  function tree(parentId) {
    const list = document.createElement('ul');
    list.className = 'topic-tree';
    for (const node of groups.get(parentId) ?? []) {
      const item = document.createElement('li');
      const choice = pickerChoice(node.label, () => select(node.id));
      const row = document.createElement('div');
      row.className = 'topic-row';
      let branch, toggle;
      if (groups.has(node.id)) {
        branch = tree(node.id);
        toggle = pickerChoice('', () => setOpen(rows.get(node.id), branch.hidden));
        toggle.className = 'secondary topic-toggle';
        row.append(toggle);
      }
      row.append(choice);
      item.append(row);
      if (branch) item.append(branch);
      const entry = { node, item, choice, branch, toggle };
      rows.set(node.id, entry);
      if (branch) setOpen(entry, false);
      list.append(item);
    }
    return list;
  }

  function setOpen({ node, branch, toggle }, open) {
    branch.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', (open ? '收起 ' : '展开 ') + node.label);
  }

  details.querySelector('.topic-options').append(tree(''));
  for (const node of parents(byId.get(input.value))) setOpen(rows.get(node.id), true);
  updateSelection();

  pickerSearch(details, query => {
    const matches = query ? nodes.filter(node => pickerKey(node.label).includes(query) || pickerKey(node.id).includes(query)) : nodes;
    const matching = new Set(matches.map(node => node.id));
    const expanded = new Set(matches.flatMap(node => parents(node).map(parent => parent.id)));
    if (query && !previousExpansion) previousExpansion = new Set([...rows].filter(([, row]) => row.branch && !row.branch.hidden).map(([id]) => id));
    for (const [id, entry] of rows) {
      const { node, item, branch } = entry;
      item.hidden = Boolean(query && !matching.has(id) && !expanded.has(id) && !parents(node).some(parent => matching.has(parent.id)));
      if (branch && previousExpansion) setOpen(entry, query ? expanded.has(id) || matching.has(id) : previousExpansion.has(id));
    }
    if (!query) previousExpansion = undefined;
    empty.hidden = matches.length > 0;
    return query ? matches.map(node => rows.get(node.id).choice) : [];
  });
  clear?.addEventListener('click', () => select(''));
}
function renderSectionMath(container) {
  window.renderMathInElement?.(container, {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\[', right: '\\]', display: true },
      { left: '\\(', right: '\\)', display: false },
      { left: '$', right: '$', display: false },
    ],
    throwOnError: false,
    trust: false,
    maxSize: 20,
  });
}

function renderSectionText(container, content, html) {
  if (html) {
    container.innerHTML = html;
    renderSectionMath(container);
    return;
  }
  const paragraphs = content ? content.split(/\n\s*\n/) : ['待补充'];
  container.replaceChildren(...paragraphs.map(text => {
    const paragraph = document.createElement('p');
    paragraph.textContent = text;
    paragraph.classList.toggle('muted', !content);
    return paragraph;
  }));
  renderSectionMath(container);
}

function setSectionEditing(section, open) {
  const form = section.querySelector('.section-editor');
  const menu = section.querySelector('.section-menu');
  const content = form.elements.content;
  const text = section.querySelector('.section-text');
  if (open) {
    content.value = content.defaultValue;
    content.style.minHeight = Math.min(360, text.offsetHeight) + 'px';
    form.querySelector('[role=status]').textContent = '';
  }
  text.hidden = open;
  form.hidden = !open;
  menu.open = false;
  menu.hidden = open;
  (open ? content : menu.querySelector('summary')).focus({ preventScroll: true });
}

for (const container of document.querySelectorAll('.entry-section .section-text, .feed-text')) renderSectionMath(container);

const outlineLinks = document.querySelectorAll('.entry-outline a');
function markOutlineLink() {
  for (const link of outlineLinks) {
    if (location.hash === link.hash) {
      link.setAttribute('aria-current', 'location');
      link.closest('details').open = true;
      const earlierRevision = link.closest('.previous-revisions');
      if (earlierRevision && !earlierRevision.open) {
        earlierRevision.open = true;
        document.getElementById(location.hash.slice(1))?.scrollIntoView();
      }
    } else link.removeAttribute('aria-current');
  }
}
if (outlineLinks.length) {
  onPage(window, 'hashchange', markOutlineLink);
  markOutlineLink();
}

const sectionMenus = document.querySelectorAll('.section-menu');
const menuQuotes = new WeakMap();
for (const menu of sectionMenus) {
  const summary = menu.querySelector('summary');
  const captureQuote = () => {
    const selection = window.getSelection();
    const text = menu.closest('.entry-section').querySelector('.section-text');
    const quote = text.contains(selection?.anchorNode) && text.contains(selection?.focusNode) ? String(selection).trim() : '';
    menuQuotes.set(menu, quote);
  };
  summary.addEventListener('pointerdown', captureQuote);
  summary.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') captureQuote();
  });
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !menu.open) return;
    event.stopPropagation();
    menu.open = false;
    summary.focus({ preventScroll: true });
  });
}
if (sectionMenus.length) onPage(document, 'click', event => {
  for (const menu of sectionMenus) if (!menu.contains(event.target)) menu.open = false;
});

for (const section of document.querySelectorAll('.entry-section[data-section]')) {
  const editor = section.querySelector('.section-editor');
  const cancel = editor.querySelector('[data-edit-cancel]');
  section.querySelector('.section-edit').addEventListener('click', () => setSectionEditing(section, true));
  cancel.addEventListener('click', () => setSectionEditing(section, false));
  editor.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || cancel.disabled) return;
    event.stopPropagation();
    setSectionEditing(section, false);
  });
}

function showSavedSection(form, result) {
  const section = form.closest('.entry-section');
  const revision = section.closest('.revision');
  const editorVersion = revision.querySelector('[data-editor-version]');
  if (result.version >= Number(form.elements.version.value)) {
    for (const input of revision.querySelectorAll('input[name=version]')) input.value = result.version;
    editorVersion.hidden = false;
    editorVersion.textContent = '用户编辑';
  }
  form.elements.content.defaultValue = result.content;
  renderSectionText(section.querySelector('.section-text'), result.content, result.html);
  setSectionEditing(section, false);
}

let activeCommentDrawer = null;
function setCommentScope(drawer) {
  const section = drawer.querySelector('select[name=section]').value;
  let count = 0;
  for (const comment of drawer.querySelectorAll('[data-comment-section]')) {
    comment.hidden = section !== 'entry' && comment.dataset.commentSection !== section;
    if (!comment.hidden) count++;
  }
  drawer.querySelector('[data-no-comments]').hidden = count > 0;
}

function closeComments(restoreFocus = true) {
  if (!activeCommentDrawer) return;
  const { drawer, trigger } = activeCommentDrawer;
  drawer.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  activeCommentDrawer = null;
  if (restoreFocus) (trigger.closest('.section-menu')?.querySelector('summary') ?? trigger).focus({ preventScroll: true });
}

for (const drawer of document.querySelectorAll('.comment-drawer')) {
  const form = drawer.querySelector('[data-entry-form="comment"]');
  drawer.querySelector('[data-close-comments]').addEventListener('click', () => closeComments());
  form.elements.section.addEventListener('change', () => {
    form.elements.quote.value = '';
    setCommentScope(drawer);
  });
}

for (const trigger of document.querySelectorAll('.section-comment')) {
  trigger.addEventListener('click', () => {
    const menu = trigger.closest('.section-menu');
    const selection = menu ? menuQuotes.get(menu) ?? '' : '';
    if (menu) menu.open = false;
    const drawer = trigger.closest('.revision').querySelector('.comment-drawer');
    const form = drawer.querySelector('[data-entry-form="comment"]');
    closeComments(false);
    if (selection || form.elements.section.value !== trigger.dataset.section) form.elements.quote.value = selection.slice(0, 1000);
    form.elements.section.value = trigger.dataset.section;
    setCommentScope(drawer);
    drawer.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    activeCommentDrawer = { drawer, trigger };
    form.elements.body.focus({ preventScroll: true });
  });
}
onPage(document, 'keydown', event => {
  if (event.key === 'Escape') closeComments();
});

function showSavedComment(form, result) {
  const drawer = form.closest('.comment-drawer');
  const list = drawer.querySelector('[data-comment-list]');
  const article = document.createElement('article');
  article.className = 'comment';
  article.dataset.commentSection = result.section;
  const title = document.createElement('strong');
  title.textContent = [...form.elements.section.options].find(option => option.value === result.section)?.textContent ?? '整条';
  article.append(title);
  if (result.quote) {
    const quote = document.createElement('blockquote');
    quote.textContent = result.quote;
    article.append(quote);
  }
  const body = document.createElement('p');
  body.textContent = result.body;
  const time = document.createElement('time');
  time.dateTime = result.created_at_utc;
  time.textContent = result.created_at_utc;
  article.append(body, time);
  list.insertBefore(article, list.querySelector('[data-no-comments]'));
  setCommentScope(drawer);
  list.scrollTop = list.scrollHeight;
  form.elements.quote.value = '';
  form.elements.body.value = '';
  if (!drawer.hidden) form.elements.body.focus({ preventScroll: true });
}

for (const form of document.querySelectorAll('form[data-entry-form]')) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const status = form.querySelector('[role=status]');
    const isSection = form.dataset.entryForm === 'section';
    const route = isSection ? 'section' : 'comments';
    const payload = isSection ? { ...data, version: Number(data.version) } : data;
    const controls = form.querySelectorAll('button[type=submit], [data-edit-cancel], textarea:not([hidden]), select[name=section]');
    if (form.querySelector('button[type=submit]').disabled) return;
    for (const control of controls) control.disabled = true;
    status.textContent = '';
    try {
      const response = await fetch('/api/entries/' + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      for (const control of controls) control.disabled = false;
      if (isSection) showSavedSection(form, result);
      else showSavedComment(form, result);
    } catch (error) { status.textContent = error.message; }
    finally { for (const control of controls) control.disabled = false; }
  });
}

let knownLabels = JSON.parse(document.querySelector('#available-labels')?.dataset.labels ?? '[]');
const filterLabels = document.querySelector('[data-filter-labels]');
const updatingLabels = new Set();

function splitLabelInput(value) {
  return value.split(/[,，]/).map(label => label.trim()).filter(Boolean);
}

function selectedLabelValues(picker) {
  const selected = [...picker.querySelectorAll('[data-label-checklist] input:checked')].map(input => input.value);
  return [...new Set([...selected, ...splitLabelInput(picker.querySelector('[name=newLabels]').value)])];
}

function clearLabelPicker(picker) {
  picker.querySelector('[name=newLabels]').value = '';
  for (const input of picker.querySelectorAll('[data-label-checklist] input:checked')) input.checked = false;
  filterLabelPicker(picker);
}

function filterLabelPicker(picker) {
  const query = picker.querySelector('[name=newLabels]').value.split(/[,，]/).at(-1).trim().toLowerCase();
  const options = [...picker.querySelector('[data-label-checklist]').children];
  for (const option of options) {
    const input = option.querySelector('input');
    const value = input?.value ?? option.dataset.addLabel;
    option.hidden = !input?.checked && !value.toLowerCase().includes(query);
  }
  const empty = picker.querySelector('[data-empty-labels]');
  empty.hidden = options.some(option => !option.hidden);
  empty.textContent = options.length ? '没有匹配的标签' : knownLabels.length ? '可用标签已全部添加' : '暂无已有标签';
}

function populateLabelPicker(picker) {
  const checklist = picker.querySelector('[data-label-checklist]');
  const batch = picker.hasAttribute('data-batch-labels');
  const checked = new Set([...checklist.querySelectorAll('input:checked')].map(input => input.value));
  const applied = new Set([...picker.closest('[data-label-entry]')?.querySelectorAll('[data-remove-label]') ?? []]
    .map(button => button.dataset.removeLabel));
  const available = knownLabels.filter(label => !applied.has(label));
  checklist.replaceChildren(...available.map(label => {
    const option = document.createElement(batch ? 'label' : 'button');
    option.className = 'tag-option';
    if (batch) {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'visually-hidden';
      input.value = label;
      input.checked = checked.has(label);
      option.append(input);
    } else {
      option.type = 'button';
      option.dataset.addLabel = label;
    }
    const name = document.createElement('span');
    name.className = 'category-badge';
    name.textContent = label;
    let hash = 2166136261;
    for (const char of label.toLowerCase()) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    name.style.setProperty('--category-hue', (hash >>> 0) % 360);
    option.append(name);
    return option;
  }));
  filterLabelPicker(picker);
}

function updateLabelChoices(choices) {
  if (signal.aborted) return;
  knownLabels = choices;
  for (const picker of document.querySelectorAll('.label-add[open]')) populateLabelPicker(picker);
  if (!filterLabels) return;
  const selected = new Set([...filterLabels.querySelectorAll('input:checked')].map(input => input.value));
  filterLabels.replaceChildren(...choices.map(label => {
    const option = document.createElement('label');
    option.className = 'filter-checkbox';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'label';
    input.value = label;
    input.checked = selected.has(label);
    option.append(input, label);
    return option;
  }));
  filterLabels.parentElement.hidden = !choices.length;
}

function labelChip(label, entry) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'label-chip-remove secondary';
  button.dataset.removeLabel = label;
  button.setAttribute('aria-label', '移除标签 ' + label);
  button.textContent = '×';
  const filterable = location.pathname === '/archive' && entry.closest('[data-review-row]');
  const chip = document.createElement(filterable ? 'a' : 'span');
  chip.className = 'chip label-text';
  chip.textContent = label;
  if (filterable) {
    const url = new URL(location.href);
    url.hash = '';
    if (!url.searchParams.getAll('label').includes(label)) url.searchParams.append('label', label);
    url.searchParams.set('labelPanel', 'open');
    chip.dataset.archiveLabel = label;
    chip.href = url.href;
  }
  const group = document.createElement('span');
  group.className = 'label-chip-group';
  group.append(chip, button);
  return group;
}

async function applyBatchLabels(marked, labels) {
  const entries = [...new Set(marked.flatMap(input => [...input.closest('[data-review-row]').querySelectorAll('[data-label-entry]')]))];
  const eventIds = new Set(entries.map(entry => entry.dataset.labelEntry));
  if ([...eventIds].some(id => updatingLabels.has(id))) throw new Error('部分条目的标签正在保存，请稍后重试');
  for (const id of eventIds) updatingLabels.add(id);
  try {
    const response = await fetch('/api/entries/labels/batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemIds: marked.map(input => input.value), labels }),
    });
    const output = await response.json();
    if (!response.ok) throw new Error(output.error);
    const updated = new Map(output.items.map(item => [item.eventId, item.labels]));
    for (const entry of document.querySelectorAll('[data-label-entry]')) {
      const current = updated.get(entry.dataset.labelEntry);
      if (current) entry.querySelector('[data-applied-labels]').replaceChildren(...current.map(label => labelChip(label, entry)));
    }
    updateLabelChoices(output.choices);
    return output.items.length;
  } finally {
    for (const id of eventIds) updatingLabels.delete(id);
  }
}

function bindEntryLabels(entry) {
  const eventId = entry.dataset.labelEntry;
  const picker = entry.querySelector('.label-add');
  const summary = picker.querySelector('summary');
  const add = picker.querySelector('form');
  const status = entry.querySelector('[role=status]');
  const input = add.elements.newLabels;

  async function change(action, label, focusTarget) {
    if (updatingLabels.has(eventId)) return;
    updatingLabels.add(eventId);
    const matching = [...document.querySelectorAll('[data-label-entry]')].filter(item => item.dataset.labelEntry === eventId);
    for (const item of matching) for (const control of item.querySelectorAll('button, input')) control.disabled = true;
    status.textContent = '';
    try {
      const response = await fetch('/api/entries/labels?choices', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'add' ? { eventId, action, labels: label } : { eventId, action, label }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      for (const item of matching) item.querySelector('[data-applied-labels]').replaceChildren(...result.labels.map(label => labelChip(label, item)));
      if (action === 'add') add.reset();
      updateLabelChoices(result.choices);
    } catch (error) { status.textContent = error.message || '标签保存失败'; }
    finally {
      for (const item of matching) for (const control of item.querySelectorAll('button, input')) control.disabled = false;
      updatingLabels.delete(eventId);
      if (!signal.aborted && (document.activeElement === document.body || entry.contains(document.activeElement))) {
        const target = focusTarget?.isConnected && picker.open ? focusTarget : summary;
        target.focus({ preventScroll: true });
      }
    }
  }

  add.addEventListener('submit', event => {
    event.preventDefault();
    const labels = splitLabelInput(input.value);
    if (!labels.length) {
      status.textContent = '请输入新标签或选择已有标签';
      input.focus({ preventScroll: true });
      return;
    }
    void change('add', labels, input);
  });
  entry.addEventListener('click', event => {
    const choice = event.target.closest('[data-add-label]');
    if (choice) { void change('add', [choice.dataset.addLabel], input); return; }
    const button = event.target.closest('[data-remove-label]');
    if (button) void change('remove', button.dataset.removeLabel);
  });
  picker.addEventListener('toggle', () => {
    if (!picker.open) return;
    populateLabelPicker(picker);
    input.focus({ preventScroll: true });
  });
  picker.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !picker.open) return;
    event.stopPropagation();
    picker.open = false;
    summary.focus({ preventScroll: true });
  });
}
for (const entry of document.querySelectorAll('[data-label-entry]')) bindEntryLabels(entry);
for (const picker of document.querySelectorAll('[data-batch-labels]')) {
  picker.addEventListener('toggle', () => {
    if (!picker.open) return;
    populateLabelPicker(picker);
    picker.querySelector('[name=newLabels]').focus({ preventScroll: true });
  });
  picker.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !picker.open) return;
    event.stopPropagation();
    picker.open = false;
    picker.querySelector('summary').focus({ preventScroll: true });
  });
}
onPage(document, 'history:append', event => {
  for (const row of event.detail) {
    for (const entry of row.querySelectorAll('[data-label-entry]')) bindEntryLabels(entry);
    for (const container of row.querySelectorAll('.feed-text')) renderSectionMath(container);
  }
});
onPage(document, 'input', event => {
  const picker = event.target.closest('.label-add');
  if (!picker) return;
  if (event.target.matches('[data-label-checklist] input:checked')) {
    picker.querySelector('[name=newLabels]').value = '';
  }
  filterLabelPicker(picker);
});
onPage(document, 'click', event => {
  for (const picker of document.querySelectorAll('.label-add[open]')) {
    if (!event.composedPath().includes(picker)) picker.open = false;
  }
});
`;

export const assistantClient = String.raw`
const agentSearch = document.querySelector('[data-agent-search]');
if (agentSearch) {
  const panel = agentSearch.closest('.agent-search');
  const launcher = document.querySelector('.agent-launch');
  const thread = panel.querySelector('[data-agent-thread]');
  const input = agentSearch.elements.question;
  const button = agentSearch.querySelector('button');
  const resizeCorner = panel.querySelector('[data-agent-resize-edge="corner"]');
  const previewTitle = document.querySelector('[data-agent-preview-title]');
  const previewCopy = document.querySelector('[data-agent-preview-copy]');
  const scrollToLatest = () => { thread.scrollTop = thread.scrollHeight; };
  function fitComposer() {
    if (!panel.matches(':popover-open')) return;
    agentSearch.classList.remove('is-multiline');
    const lineHeight = Number.parseFloat(getComputedStyle(input).lineHeight);
    const wraps = input.value !== '' && input.scrollHeight > Math.ceil(lineHeight);
    agentSearch.classList.toggle('is-multiline', wraps);
  }
  input.addEventListener('input', fitComposer);
  const sizeKey = 'ai-infra-assistant-size';
  const openKey = 'ai-infra-assistant-open';
  const draftKey = 'ai-infra-assistant-draft';
  function parseSize(raw) {
    try {
      const stored = JSON.parse(raw || 'null');
      return {
        ...(Number.isFinite(stored?.width) && stored.width >= 240 ? { width: stored.width } : {}),
        ...(Number.isFinite(stored?.height) && stored.height >= 300 ? { height: stored.height } : {}),
      };
    } catch { return {}; }
  }
  let size = parseSize(readPreference(sizeKey));
  function applySize() {
    for (const edge of ['width', 'height']) {
      const variable = '--agent-panel-' + edge;
      if (size[edge] === undefined) panel.style.removeProperty(variable);
      else panel.style.setProperty(variable, size[edge] + 'px');
    }
    fitComposer();
  }
  applySize();
  function resizeTo(width, height) {
    const bounds = panel.getBoundingClientRect();
    if (width !== undefined) size.width = Math.round(Math.max(240, Math.min(width, bounds.right - 18)));
    if (height !== undefined) size.height = Math.round(Math.max(300, Math.min(height, bounds.bottom - 18)));
    applySize();
  }
  function rememberSize() {
    try {
      if (Object.keys(size).length) localStorage.setItem(sizeKey, JSON.stringify(size));
      else localStorage.removeItem(sizeKey);
    } catch { /* Resizing remains available without storage. */ }
  }
  function resetSize() {
    size = {};
    applySize();
    rememberSize();
  }
  let drag;
  panel.addEventListener('pointerdown', event => {
    const grip = event.target.closest('[data-agent-resize-edge]');
    if (!grip || !event.isPrimary || event.button !== 0) return;
    const { width, height } = panel.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, width, height, edge: grip.dataset.agentResizeEdge };
    grip.setPointerCapture(event.pointerId);
  });
  panel.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const width = drag.edge === 'top' ? undefined : drag.width + drag.x - event.clientX;
    const height = drag.edge === 'left' ? undefined : drag.height + drag.y - event.clientY;
    resizeTo(width, height);
  });
  panel.addEventListener('lostpointercapture', event => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    rememberSize();
  });
  resizeCorner.addEventListener('dblclick', resetSize);
  resizeCorner.addEventListener('keydown', event => {
    if (event.key === 'Home') {
      event.preventDefault();
      resetSize();
      return;
    }
    const arrow = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
    if (!arrow) return;
    event.preventDefault();
    const { width, height } = panel.getBoundingClientRect();
    resizeTo(arrow[0] ? width + arrow[0] * 24 : undefined, arrow[1] ? height + arrow[1] * 24 : undefined);
    rememberSize();
  });
  function fitAssistant() {
    const column = document.querySelector('.listing-column') ?? document.querySelector('main');
    const available = launcher.getBoundingClientRect().right - column.getBoundingClientRect().right - 12;
    panel.style.setProperty('--agent-free-width', Math.max(0, Math.floor(available)) + 'px');
    fitComposer();
  }
  window.addEventListener('resize', fitAssistant);
  const changedKey = 'ai-infra-assistant-changed';
  const snapshotKey = 'ai-infra-assistant-snapshot';
  const pendingKey = 'ai-infra-assistant-pending';
  // Drafts and panel visibility belong to the current tab. Reuse legacy drafts once.
  try {
    for (const key of [draftKey, openKey]) {
      const legacy = localStorage.getItem(key);
      if (legacy === null || sessionStorage.getItem(key) !== null) continue;
      sessionStorage.setItem(key, legacy);
      localStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable. */ }
  const notice = panel.querySelector('.agent-status');
  const announcement = panel.querySelector('[data-agent-announcement]');
  const welcome = thread.querySelector('.agent-welcome');
  let version = '';
  let poll;
  let syncing = false;
  let syncAgain = false;
  let submission;
  let sending;
  let retryAt = 0;
  let stopping = false;
  let focusOnOpen = false;
  let lastTurns = [];
  const renderedTurns = new Map();
  const activeTurn = () => lastTurns.findLast(turn => !turn.result && !turn.error && turn.phase !== 'stopped');
  const followingLatest = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 32;
  let readingTop;
  function revealLatestReply() {
    const node = renderedTurns.get(lastTurns.at(-1)?.id)?.node;
    if (node?.querySelector('.agent-answer') && node.offsetHeight > thread.clientHeight - 36) {
      const start = node.querySelector('.agent-message').offsetHeight < thread.clientHeight / 3 ? node : node.querySelector('.agent-reply');
      thread.scrollTop += start.getBoundingClientRect().top - thread.getBoundingClientRect().top - 18;
    } else scrollToLatest();
  }
  const syncError = '连接中断，正在重新连接资讯助手。';
  const submitError = '暂时无法确认是否已收到，恢复连接后会核对原请求。';
  const stopError = '暂时无法确认是否已停止，恢复连接后会重试停止。';
  function restoreSubmission() {
    try {
      const pending = JSON.parse(sessionStorage.getItem(pendingKey) || 'null');
      const url = URL.parse(pending?.url ?? '');
      submission = url?.origin === location.origin && url.pathname === '/api/agent-search' && typeof pending.id === 'string'
        && typeof pending.question === 'string' && pending.question.trim() ? pending : undefined;
    } catch { /* Optional browser storage. */ }
  }
  function rememberSubmission(value) {
    submission = value;
    try {
      if (value) sessionStorage.setItem(pendingKey, JSON.stringify(value));
      else sessionStorage.removeItem(pendingKey);
    } catch { /* Optional browser storage. */ }
  }
  function preferenceStorage(key) {
    return key === draftKey || key === openKey ? sessionStorage : localStorage;
  }
  function readPreference(key) {
    try { return preferenceStorage(key).getItem(key); } catch { return null; }
  }
  function savePreference(key, value) {
    try { preferenceStorage(key).setItem(key, value); } catch { /* Optional browser storage. */ }
  }
  function panelOpen() { return panel.matches(':popover-open'); }
  function showPanel(open) {
    if (open && !panelOpen()) panel.showPopover();
    if (!open && panelOpen()) panel.hidePopover();
  }
  input.addEventListener('input', () => savePreference(draftKey, input.value));
  launcher.addEventListener('click', () => {
    focusOnOpen = !panelOpen();
    panel.classList.toggle('agent-enter', focusOnOpen);
  });
  panel.addEventListener('beforetoggle', event => {
    if (event.newState === 'closed') readingTop = followingLatest() ? undefined : thread.scrollTop;
  });
  panel.addEventListener('toggle', event => {
    const open = event.newState === 'open';
    savePreference(openKey, open ? '1' : '0');
    if (open) {
      fitAssistant();
      if (readingTop === undefined) revealLatestReply();
      else thread.scrollTop = readingTop;
      if (focusOnOpen) input.focus({ preventScroll: true });
      void syncThread();
    } else panel.classList.remove('agent-enter');
    focusOnOpen = false;
  });
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    panel.hidePopover();
    launcher.focus({ preventScroll: true });
  });
  function updateComposer() {
    const active = activeTurn();
    const busy = Boolean(submission || active || stopping);
    const waiting = stopping || submission?.cancelRequested || active?.phase === 'stopping';
    for (const retry of thread.querySelectorAll('.agent-retry')) retry.disabled = busy;
    button.type = busy ? 'button' : 'submit';
    button.toggleAttribute('data-agent-running', busy);
    button.disabled = waiting;
    const label = busy ? waiting ? '正在停止' : '停止' : '发送';
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-keyshortcuts', busy ? 'Control+C' : 'Enter');
    button.title = label + (waiting ? '' : busy ? '（Ctrl+C）' : '（Enter）');
  }
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    event.preventDefault();
    if (button.type === 'submit' && input.value.trim()) agentSearch.requestSubmit();
  });
  panel.addEventListener('keydown', event => {
    if (!panelOpen() || button.type !== 'button' || !event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
      event.key.toLowerCase() !== 'c' || event.defaultPrevented || event.isComposing) return;
    if (window.getSelection()?.toString() || (document.activeElement === input && input.selectionStart !== input.selectionEnd)) return;
    event.preventDefault();
    void stopReply();
  });
  button.addEventListener('click', () => { if (button.type === 'button') void stopReply(); });
  function referenceLink(item, local, label = item.title) {
    const url = URL.parse(item.url, location.origin);
    if (!url) return null;
    if (local ? url.origin !== location.origin || !url.pathname.startsWith('/events/') : url.protocol !== 'https:') return null;
    const link = document.createElement('a');
    link.href = url.href;
    link.textContent = label;
    if (label === '[' + item.ref + ']') {
      link.className = 'agent-citation';
      link.title = item.title;
      link.setAttribute('aria-label', label + ' ' + item.title);
    }
    if (!local) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    return link;
  }
  function references(reply, heading, entries, local) {
    if (!entries?.length) return;
    const results = document.createElement('ul');
    results.className = 'agent-results';
    for (const item of entries) {
      const link = referenceLink(item, local, '[' + item.ref + '] ' + item.title);
      if (!link) continue;
      const row = document.createElement('li');
      row.append(link);
      if (item.excerpt) {
        const excerpt = document.createElement('p');
        excerpt.textContent = item.excerpt;
        row.append(excerpt);
      }
      results.append(row);
    }
    if (!results.children.length) return;
    const details = document.createElement('details');
    details.className = 'agent-sources';
    const label = document.createElement('summary');
    label.textContent = heading + '（' + results.children.length + '）';
    details.append(label, results);
    reply.append(details);
  }
  function linkCitations(html, output) {
    const refs = new Map([...output.local ?? [], ...output.web ?? []].map(item => [item.ref, item]));
    if (!refs.size) return;
    const walker = document.createTreeWalker(html, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.parentElement.closest('a, code, pre, .agent-math') && /\[[LW]\d+/.test(node.data)) nodes.push(node);
    }
    for (const node of nodes) {
      node.replaceWith(...node.data.split(/(\[[LW]\d+(?:[\s,，、]+[LW]\d+)*\])/g).flatMap((value, index) => {
        if (!(index % 2)) return [value];
        return value.match(/[LW]\d+/g).map(id => {
          const item = refs.get(id);
          const label = '[' + id + ']';
          return item && referenceLink(item, id.startsWith('L'), label) || label;
        });
      }));
    }
  }
  function showAnswer(reply, output) {
    const body = document.createElement('div');
    body.className = 'agent-answer agent-answer-plain';
    body.textContent = output.answer;
    reply.append(body);
    void loadAssistantMarkdown().then(async markdown => {
      if (!body.isConnected) return;
      const following = followingLatest();
      body.innerHTML = markdown.render(output.answer);
      body.classList.remove('agent-answer-plain');
      linkCitations(body, output);
      if (following) revealLatestReply();
      const formulas = body.querySelectorAll('.agent-math');
      if (!formulas.length) return;
      await loadWorkspaceKatex();
      if (!body.isConnected) return;
      const followMath = followingLatest();
      for (const formula of formulas) window.katex.render(formula.textContent, formula,
        { displayMode: formula.classList.contains('agent-math-display'), throwOnError: false, trust: false, maxExpand: 300, maxSize: 20 });
      if (followMath) revealLatestReply();
    }).catch(() => { linkCitations(body, output); });
  }
  function archiveLink(output) {
    const url = URL.parse(output?.archivedUrl || '', location.origin);
    return url?.origin === location.origin && url.pathname === '/archive' && url.hash.startsWith('#review-') ? url : null;
  }
  function changeLink(value, text) {
    const url = URL.parse(value ?? '', location.origin);
    if (!value || !url || (url.origin !== location.origin && url.protocol !== 'https:')) return null;
    const link = document.createElement('a');
    link.href = url.href;
    link.textContent = text;
    if (url.origin !== location.origin) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    return link;
  }
  function proposedChanges(reply, turn) {
    for (const proposal of turn.proposals ?? []) {
      const change = document.createElement('div');
      change.className = 'agent-change';
      const heading = document.createElement('strong');
      heading.textContent = proposal.title;
      change.append(heading);
      if (proposal.details.length && proposal.state !== 'applied' && proposal.state !== 'dismissed') {
        const details = document.createElement('details');
        details.open = proposal.details.length <= 3;
        const summary = document.createElement('summary');
        summary.textContent = '查看拟修改内容';
        const list = document.createElement('ul');
        for (const detail of proposal.details) {
          const row = document.createElement('li');
          row.append(changeLink(detail.href, detail.text) ?? document.createTextNode(detail.text));
          list.append(row);
        }
        details.append(summary, list);
        change.append(details);
      }
      if (proposal.state === 'pending' && (turn.result || turn.error || turn.phase === 'stopped')) {
        const actions = document.createElement('div');
        actions.className = 'agent-change-actions';
        for (const [decision, title] of [['dismiss', '放弃'], ['confirm', proposal.kind === 'archive' ? '确认归档' : '确认修改']]) {
          const control = document.createElement('button');
          control.type = 'button';
          control.textContent = title;
          if (decision === 'dismiss') control.className = 'secondary';
          control.addEventListener('click', async () => {
            const controls = [...actions.querySelectorAll('button')];
            for (const item of controls) item.disabled = true;
            notice.textContent = '';
            try {
              const response = await fetch('/api/agent-search/change', { method: 'POST',
                headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(12000),
                body: JSON.stringify({ requestId: turn.id, proposalId: proposal.id, decision }) });
              if (!response.ok) throw new Error((await response.json()).error);
              savePreference(changedKey, proposal.id + ':' + decision);
            } catch (error) {
              notice.textContent = error.name === 'TimeoutError' ? '暂时无法确认提交结果，重新连接后请查看状态。' : error.message;
            } finally {
              await syncThread();
              for (const item of controls) item.disabled = false;
            }
          });
          actions.append(control);
        }
        change.append(actions);
      } else {
        const status = document.createElement('p');
        const labels = { pending: '等待任务结束后确认', applied: '已保存', dismissed: '已放弃', expired: '预览已失效，请重新发起操作', failed: '未保存' };
        status.textContent = proposal.error || labels[proposal.state] || '';
        const receipt = proposal.state === 'applied' && changeLink(proposal.href, '查看结果');
        if (receipt) status.append(' · ', receipt);
        change.append(status);
      }
      reply.append(change);
    }
  }
  function activityLabel(turn) {
    const running = turn.tools?.findLast(tool => tool.state === 'running');
    return turn.phase === 'stopping' ? '正在停止…' : running ? running.label + '…'
      : turn.phase === 'writing' ? '正在生成回复…' : '正在分析请求…';
  }
  function activity(reply, turn, previous) {
    const tools = turn.tools ?? [];
    const busy = !turn.result && !turn.error && turn.phase !== 'stopped';
    if (!tools.length) {
      if (busy) {
        const status = document.createElement('p');
        status.className = 'agent-activity-status';
        status.textContent = activityLabel(turn);
        reply.append(status);
      }
      return;
    }
    const details = document.createElement('details');
    details.className = 'agent-activity';
    details.open = previous ?? busy;
    const summary = document.createElement('summary');
    summary.textContent = busy ? activityLabel(turn) : '工具记录 · ' + tools.length + ' 次';
    const list = document.createElement('ol');
    for (const tool of tools) {
      const item = document.createElement('li');
      const description = document.createElement('span');
      description.textContent = tool.label;
      const status = document.createElement('span');
      status.className = 'agent-tool-status';
      status.textContent = tool.summary ?? (tool.state === 'done' ? '完成' : tool.state === 'error' ? '失败'
        : turn.phase === 'stopped' ? '已停止' : turn.error ? '中断' : '执行中');
      item.append(description, status);
      list.append(item);
    }
    details.append(summary, list);
    reply.append(details);
  }
  function turnNodes(turn, activityOpen) {
    const message = document.createElement('p');
    message.className = 'agent-message';
    message.textContent = turn.question;
    const reply = document.createElement('div');
    reply.className = 'agent-reply';
    const output = turn.result;
    activity(reply, turn, activityOpen);
    if (turn.phase === 'stopped' || turn.error) {
      const status = document.createElement('p');
      status.className = turn.error ? 'agent-turn-error' : 'agent-activity-status';
      status.textContent = turn.error ?? '已停止生成';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'secondary agent-retry';
      retry.textContent = '重试';
      retry.title = '在当前页面重新发送这条问题';
      retry.addEventListener('click', () => startSubmission(turn.question, false));
      status.append(' ', retry);
      reply.append(status);
    }
    if (turn.partial && !output) showAnswer(reply, { answer: turn.partial });
    proposedChanges(reply, turn);
    if (typeof output?.answer !== 'string') return [message, reply];
    showAnswer(reply, output);
    const archived = archiveLink(output);
    if (archived) {
      const link = document.createElement('a');
      link.href = archived.href;
      link.textContent = '查看已归档条目';
      reply.append(link);
    }
    references(reply, '库内资讯', output.local, true);
    references(reply, '网上来源', output.web, false);
    return [message, reply];
  }
  function renderSnapshot(snapshot) {
    const following = !version || followingLatest();
    version = snapshot.version;
    lastTurns = snapshot.turns;
    const latest = lastTurns.at(-1);
    const active = activeTurn();
    const accessibleStatus = active ? activityLabel(active) : latest?.phase === 'stopped' ? '已停止生成'
      : latest?.error ?? (latest?.result ? '回复已生成' : '');
    if (announcement.textContent !== accessibleStatus) announcement.textContent = accessibleStatus;
    updateComposer();
    const ids = new Set(lastTurns.map(turn => turn.id));
    for (const [id, cached] of renderedTurns) {
      if (ids.has(id)) continue;
      cached.node.remove();
      renderedTurns.delete(id);
    }
    if (latest) welcome.remove();
    else if (!welcome.isConnected) thread.append(welcome);
    for (const turn of lastTurns) {
      const signature = JSON.stringify(turn);
      const cached = renderedTurns.get(turn.id);
      if (cached?.signature === signature) continue;
      const node = cached?.node ?? document.createElement('div');
      const oldActivity = node.querySelector('.agent-activity');
      const focusedActivity = oldActivity?.contains(document.activeElement);
      const open = oldActivity?.open;
      node.replaceChildren(...turnNodes(turn, open));
      if (!cached) thread.append(node);
      if (focusedActivity) node.querySelector('summary')?.focus({ preventScroll: true });
      renderedTurns.set(turn.id, { node, signature });
    }
    previewTitle.textContent = latest ? '最近的任务' : '资讯助手';
    previewCopy.textContent = latest ? latest.question.replace(/\s+/g, ' ').slice(0, 180) : '检索资讯、整理归档或处理项目任务。';
    if (following) revealLatestReply();
  }
  async function syncThread() {
    clearTimeout(poll);
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    try {
      const query = new URLSearchParams({ since: version });
      if (submission) query.set('requestId', submission.id);
      const response = await fetch('/api/agent-search?' + query, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('暂时无法同步资讯助手。');
      const snapshot = await response.json();
      if (snapshot.turns) {
        renderSnapshot(snapshot);
        if (!activeTurn()) {
          try { sessionStorage.setItem(snapshotKey, JSON.stringify(snapshot)); } catch { /* Optional browser storage. */ }
        }
      }
      if (notice.textContent === syncError) notice.textContent = '';
      if (submission && submission.id === query.get('requestId')) {
        const turn = snapshot.requested;
        if (submission.cancelRequested) {
          // A lost stop response must never turn into a fresh submit, even after navigation.
          if (turn?.result || turn?.error || turn?.phase === 'stopping' || turn?.phase === 'stopped') receivedSubmission(submission.id);
          else if (Date.now() >= retryAt) void stopReply();
        } else if (turn) receivedSubmission(submission.id);
        else if (turn === null && Date.now() >= retryAt) void sendSubmission();
      }
    } catch {
      if (!notice.textContent || notice.textContent === submitError) notice.textContent = syncError;
    } finally {
      syncing = false;
      updateComposer();
      if (syncAgain) { syncAgain = false; void syncThread(); }
      else if (panelOpen() || activeTurn() || submission) poll = setTimeout(syncThread, submission ? 1800 : activeTurn() ? 450 : 3000);
    }
  }
  window.addEventListener('storage', event => {
    if (event.key === changedKey) void syncThread();
    if (event.key === sizeKey) {
      size = parseSize(event.newValue);
      applySize();
    }
  });
  function restorePanel() {
    restoreSubmission();
    updateComposer();
    input.value = readPreference(draftKey) ?? input.value;
    showPanel(readPreference(openKey) === '1');
    fitAssistant();
    void syncThread();
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted) restorePanel();
  });
  window.addEventListener('pagehide', () => clearTimeout(poll));
  document.addEventListener('visibilitychange', () => {
    if ((submission || panelOpen()) && document.visibilityState === 'visible') void syncThread();
  });
  window.addEventListener('online', () => { retryAt = 0; void syncThread(); });
  async function stopReply() {
    const active = activeTurn();
    const current = submission ?? (active && { id: active.id, question: active.question, url: agentSearch.action });
    if (!current || stopping || (active?.id === current.id && active.phase === 'stopping')) return;
    const requestId = current.id;
    rememberSubmission({ ...current, cancelRequested: true });
    stopping = true;
    updateComposer();
    try {
      const response = await fetch('/api/agent-search/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ requestId, pendingQuestion: current.question }), keepalive: true,
      });
      if (!response.ok) throw new Error('暂时无法停止，请重试。');
      receivedSubmission(requestId);
      savePreference(changedKey, requestId + ':stop');
    } catch {
      if (submission?.id === requestId) {
        notice.textContent = stopError;
        retryAt = Date.now() + 5000;
      }
    } finally {
      stopping = false;
      await syncThread();
    }
  }
  function receivedSubmission(id) {
    if (submission?.id !== id) return;
    rememberSubmission(undefined);
    if (sending === id) sending = undefined;
    if ([submitError, syncError, stopError].includes(notice.textContent)) notice.textContent = '';
  }
  async function sendSubmission() {
    if (!submission || submission.cancelRequested || sending || stopping) return;
    const { id: requestId, question, url } = submission;
    sending = requestId;
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, requestId }), signal: AbortSignal.timeout(12000), keepalive: true });
      const output = await response.json();
      if (submission?.id !== requestId || submission.cancelRequested) return;
      if (response.status === 202 && output.id === requestId) {
        receivedSubmission(requestId);
        savePreference(changedKey, requestId);
        scrollToLatest();
      } else if ([400, 403, 409, 503].includes(response.status) && typeof output.error === 'string') {
        receivedSubmission(requestId);
        notice.textContent = output.error;
        if (!input.value && !readPreference(draftKey)) {
          input.value = question;
          savePreference(draftKey, question);
          fitComposer();
        }
      } else throw new Error(submitError);
    } catch {
      if (submission?.id === requestId && !submission.cancelRequested) {
        notice.textContent = submitError;
        retryAt = Date.now() + 5000;
      }
    } finally {
      if (sending === requestId) sending = undefined;
      void syncThread();
    }
  }
  function startSubmission(question, clearDraft) {
    if (submission || sending || activeTurn() || stopping) return;
    rememberSubmission({ id: crypto.randomUUID(), question, url: agentSearch.action });
    retryAt = 0;
    updateComposer();
    notice.textContent = '';
    if (clearDraft) {
      input.value = '';
      savePreference(draftKey, '');
      fitComposer();
    }
    input.focus({ preventScroll: true });
    void sendSubmission();
  }
  agentSearch.addEventListener('submit', event => {
    event.preventDefault();
    const question = input.value.trim();
    if (!question) { input.value = ''; input.reportValidity(); return; }
    startSubmission(question, true);
  });
  try {
    const cached = JSON.parse(sessionStorage.getItem(snapshotKey) || 'null');
    if (cached && typeof cached.version === 'string' && Array.isArray(cached.turns)) renderSnapshot(cached);
  } catch { /* The server restores the conversation when the tab has no cached copy. */ }
  restorePanel();
}
`;
