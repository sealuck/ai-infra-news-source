import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { listComments, readEntryEdit, revisionEntities, saveEntry, sectionLabels, type EntryDraft, type Section } from '../app/entries.js';
import { paperLinks, readAbstractTranslation, readPaperMetadata, readPaperReading } from '../app/paper-reading.js';
import { publicSourceUrl } from '../app/public-feed.js';
import { getEvent, getEvents, listTopics, type listItems } from '../app/queries.js';
import { folded } from '../core/search.js';
import { hash } from '../core/json.js';
import { newsTitle } from '../core/news-title.js';
import { displayDigest, paperDigestParts } from '../core/news-digest.js';
import type { TimeEvidence } from '../core/time.js';
import { creditList, esc, paragraphs, readingLinks, readingParagraphs, safeLink } from './views.js';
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

function revisionCredits(db: DatabaseSync, event: Event, revision: Revision, draft: EntryDraft) {
  const reported = reportedCredits(object(originalSummary(revision).background));
  const entities = revisionEntities(db, revision.id);
  const byline = event.kind === 'paper' ? readPaperReading(db, revision.id)?.evidence.html?.byline ?? [] : [];
  const authors = draft.entities?.author ?? (reported.authors.length ? reported.authors
    : byline.length ? byline.map(author => author.name) : entities.author);
  const affiliations = draft.entities?.organization ?? (reported.affiliations.length ? reported.affiliations
    : [...byline.flatMap(author => author.affiliations), ...entities.organization]);
  return { authors: uniqueNames(authors), affiliations: uniqueNames(affiliations), reported };
}

function originalDraft(event: Event, revision: Revision): EntryDraft {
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
  const sources = new Map(event.evidence.map(evidence => [evidence.url, evidence.label ?? evidence.source]));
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

export function draftFor(db: DatabaseSync, event: Event, revision: Revision) {
  const edited = readEntryEdit(db, revision.id);
  if (!edited) return { draft: originalDraft(event, revision), version: 0, actor: '' };
  if (revision.importedDigest && !Object.hasOwn(edited.draft.sections, 'digest')) {
    const original = originalDraft(event, revision);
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

export function hasReadingDetail(event: Event, revision: Revision, prepared: ReturnType<typeof draftFor>) {
  return (event.kind === 'paper' && paperLinks(event.id, revision.revision_key) !== null) || hasStructuredAnalysis(event, revision, prepared);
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

function paperEvidence(db: DatabaseSync, event: Event, revision: Revision, originalId: string, readOnly: boolean) {
  const links = event.kind === 'paper' && paperLinks(event.id, revision.revision_key);
  if (!links) return { byline: '', reading: '' };
  const saved = readPaperReading(db, revision.id);
  const { html } = saved?.evidence ?? {};
  const metadata = readPaperMetadata(db, event.id, revision.id);
  const linkedAuthors = html?.byline.filter(author => uniqueNames(author.affiliations).length) ?? [];
  const byline = linkedAuthors.length ? '<details class="paper-byline"><summary>查看原文作者与机构对应</summary><dl>'
    + linkedAuthors.map(author => '<div><dt>' + esc(author.name) + '</dt><dd>'
      + esc(uniqueNames(author.affiliations).join('、')) + '</dd></div>').join('') + '</dl><p>'
    + safeLink(links.html, revision.revision_key + ' 原文') + '</p></details>' : '';
  const state = saved?.delayed ? '<p class="muted">部分原文证据暂未取到，系统会自动重试。</p>'
    : !metadata?.abstract ? (readOnly ? '<p>' + safeLink(links.abstract, '在 arXiv 阅读原文摘要') + '</p>'
      : '<p class="muted">正在补充本版本的论文题录与原文出处。</p>') : '';
  const abstract = metadata?.abstract ?? '';
  const imported = object(originalSummary(revision).abstractTranslation);
  const translation = abstract ? readAbstractTranslation(db, revision.id, abstract)
    || (imported.originalHash === hash(abstract) ? plain(imported.text) : '') : '';
  const pairs = abstract && translation ? abstractPairs(abstract, translation) : [];
  const original = abstract ? '<p lang="en"><strong>' + esc(metadata?.title) + '</strong></p>' : '';
  const body = pairs.length
    ? pairs.map(pair => '<div class="abstract-pair"><p lang="en">' + esc(pair.english)
      + '</p><p lang="zh-CN">' + esc(pair.chinese) + '</p></div>').join('')
    : (abstract ? '<div class="section-text" lang="en">' + paragraphs(abstract) + '</div>' : '')
      + (translation ? '<h4>中文译文</h4><div class="section-text" lang="zh-CN">' + paragraphs(translation) + '</div>' : '');
  const sections = html?.sections.length ? '<details class="paper-index"><summary>原文章节</summary><ul>'
    + html.sections.map(section => '<li>' + safeLink(links.html + '#' + section.anchor, section.title) + '</li>').join('') + '</ul></details>' : '';
  const reading = '<section class="entry-section paper-abstract"><h3 id="' + originalId + '">' + abstractTitle + '</h3>'
    + state + original + body + sections + '</section>';
  return { byline, reading };
}

function publicLinks(sources: EntryDraft['sources']) {
  return sources.flatMap(source => {
    const url = publicSourceUrl(source.url);
    return url ? [{ ...source, url }] : [];
  });
}

export function readingCards(db: DatabaseSync, rows: ReturnType<typeof listItems>, readOnly = false) {
  const events = getEvents(db, rows.map(row => row.event_id));
  return rows.map(row => {
    const event = events.get(row.event_id)!;
    const revision = event.revisions.find(candidate => candidate.id === row.revision_id);
    assert(revision, 'Missing review revision');
    const prepared = draftFor(db, event, revision);
    const { draft, actor } = prepared;
    const background = object(originalSummary(revision).background);
    const { authors, affiliations } = revisionCredits(db, event, revision, draft);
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
    const sources = displaySources(readOnly ? publicLinks(draft.sources) : draft.sources, { id: event.id, title });
    return {
      ...row, title, kind: event.kind, published, blocks, hasDetail: hasReadingDetail(event, revision, prepared),
      sources: paper ? paperCardSources(sources, event.id, revision.revision_key) : sources,
      authors, affiliations,
    };
  });
}

const hidden = (name: string, value: string | number) => '<input type="hidden" name="' + name + '" value="' + esc(value) + '">';
export function agentSearchPanel(endpoint: string, scope: string, date: string, batchForm: string) {
  return '<details class="agent-search"><summary><span>Agent 辅助检索</span>' + scope + date + '</summary>'
    + '<div class="agent-search-body"><form data-agent-search action="' + esc(endpoint) + '" method="post">'
    + '<input name="question" type="search" aria-label="检索问题" placeholder="例如：哪些论文优化了 GPU 算子的调度？" maxlength="500" required>'
    + '<button type="submit">检索</button></form><p class="agent-search-status" role="status"></p><ol data-agent-results></ol></div>'
    + '</details>' + batchForm;
}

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
  const evidence = paperEvidence(db, event, revision, sectionId('original'), readOnly);
  const credits = event.kind === 'paper' ? revisionCredits(db, event, revision, draft) : null;
  const paperMetadata = credits ? creditList([
    { label: '作者', names: credits.authors }, { label: '机构', names: credits.affiliations },
  ], 'paper-credits detail-credits') : '';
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
  const originalLabels = credits && actor ? new Map(originalDraft(event, revision).sources.map(source => [source.url, source.label])) : null;
  const references = credits ? [...draft.sources, ...readingLinks(draft.sections.reading ?? '')] : draft.sources;
  const sources = displaySources((readOnly ? publicLinks(references) : references).map(source => !source.label.trim() || /^(?:核验材料|出处)$/.test(source.label.trim())
    ? { ...source, label: originalLabels?.get(source.url) || source.label } : source), { id: event.id, title: newsTitle(draft.title, event.kind) })
    .filter(source => !credits || !/^https:\/\/(?:www\.)?papers\.cool\/arxiv\//.test(source.url));
  const sourceTitle = credits ? '相关资料' : '出处';
  const outlineLink = (key: string, label: string) => '<li><a href="#' + sectionId(key) + '">' + esc(label) + '</a></li>';
  const folder = (label: string, items: string) => items
    ? '<details open><summary>' + label + '</summary><ul>' + items + '</ul></details>' : '';
  const reviewLinks = sections.filter(key => key !== 'reading').map(key => outlineLink(key, sectionTitle(key))).join('');
  const materialLinks = [
    sections.includes('reading') ? outlineLink('reading', sectionTitle('reading')) : '',
    evidence.reading ? outlineLink('original', abstractTitle) : '',
    sources.length ? outlineLink('sources', sourceTitle) : '',
  ].join('');
  const outline = reviewLinks || materialLinks ? '<nav class="entry-outline" aria-label="本版本章节">'
    + folder(event.kind === 'paper' ? '论文评读' : '条目分析', reviewLinks) + folder('资料与核验', materialLinks) + '</nav>' : '';
  const snapshot = object(revision.snapshot);
  const verification = snapshot.verification === 'queued' ? '<p class="muted">作者背景正在后台核验。</p>'
    : snapshot.verification === 'pending' ? '<p class="muted">部分作者背景有待核验。</p>' : '';
  const attribution = paperMetadata + evidence.byline + verification;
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
    + evidence.reading + (snapshot.note ? '<p><strong>归档备注</strong> ' + esc(snapshot.note) + '</p>' : '')
    + (sources.length ? '<section class="entry-section' + (credits ? ' paper-resources' : '') + '"><h3 id="' + sectionId('sources') + '">' + sourceTitle + '</h3><ul>'
      + sources.map(source => '<li>' + safeLink(source.url, source.label) + '</li>').join('') + '</ul></section>' : '')
    + '</div></div>' + comments + '</article>';
}

export const workspaceClient = String.raw`
const watchSettings = document.querySelector('[data-watch-settings]');
if (watchSettings) {
  const links = [...watchSettings.querySelectorAll('[data-watch-view]')];
  const panels = [...watchSettings.querySelectorAll('[data-watch-panel]')];
  const viewField = watchSettings.querySelector('.settings-search [name=view]');
  const clearSearch = watchSettings.querySelector('[data-watch-clear]');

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
  window.addEventListener('popstate', showWatchView);
}

const sharedFilters = document.querySelector('[data-shared-filters]');
if (sharedFilters) {
  const more = sharedFilters.querySelector('.filter-more');
  const tags = sharedFilters.querySelector('.tag-filter');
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
  if (tags) document.addEventListener('click', event => {
    const link = event.target.closest('[data-archive-label]');
    if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const option = [...tags.querySelectorAll('input[name="label"]')].find(input => input.value === link.dataset.archiveLabel);
    if (!option) return;
    event.preventDefault();
    option.checked = true;
    sharedFilters.requestSubmit();
  });
  window.addEventListener('pageshow', syncListLinks);
  syncListLinks();
}

const agentSearch = document.querySelector('[data-agent-search]');
if (agentSearch) {
  const panel = agentSearch.closest('.agent-search');
  const status = panel.querySelector('[role=status]');
  const results = panel.querySelector('[data-agent-results]');
  const button = agentSearch.querySelector('button');
  agentSearch.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled) return;
    const question = agentSearch.elements.question.value.trim();
    if (!question) {
      status.textContent = '请输入检索问题。';
      return;
    }
    button.disabled = true;
    results.replaceChildren();
    status.textContent = '正在检索当前筛选范围…';
    try {
      const response = await fetch(agentSearch.action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }),
      });
      const output = await response.json();
      if (!response.ok) throw new Error(output.error);
      const params = new URL(agentSearch.action).searchParams;
      params.delete('scope');
      for (const item of output.items) {
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = '/events/' + encodeURIComponent(item.id) + (params.size ? '?' + params : '');
        link.textContent = item.title;
        const reason = document.createElement('p');
        reason.textContent = item.reason;
        row.append(link, reason);
        results.append(row);
      }
      const empty = output.items.length ? '' : '未找到直接相关条目。';
      status.textContent = empty + (output.limited ? '本次仅检查了初筛候选，可缩小范围后再试。' : '');
    } catch (error) {
      status.textContent = error.message || '检索失败，请重试。';
    } finally {
      button.disabled = false;
    }
  });
}

function setupPicker(control, details) {
  const summary = details.querySelector('summary');
  function close() {
    details.open = false;
    summary.focus({ preventScroll: true });
  }
  document.addEventListener('click', event => {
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
  window.addEventListener('hashchange', markOutlineLink);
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
if (sectionMenus.length) document.addEventListener('click', event => {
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
document.addEventListener('keydown', event => {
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
}

function populateLabelPicker(picker) {
  const checklist = picker.querySelector('[data-label-checklist]');
  const checked = new Set([...checklist.querySelectorAll('input:checked')].map(input => input.value));
  const applied = new Set([...picker.closest('[data-label-entry]')?.querySelectorAll('[data-remove-label]') ?? []]
    .map(button => button.dataset.removeLabel));
  const available = knownLabels.filter(label => !applied.has(label));
  checklist.replaceChildren(...available.map(label => {
    const option = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = label;
    input.checked = checked.has(label);
    const name = document.createElement('span');
    name.textContent = label;
    option.append(input, name);
    return option;
  }));
  const empty = picker.querySelector('[data-empty-labels]');
  empty.hidden = available.length > 0;
  empty.textContent = knownLabels.length ? '可用标签已全部添加' : '暂无已有标签';
}

function updateLabelChoices(choices) {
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
  button.className = 'chip secondary';
  button.dataset.removeLabel = label;
  button.setAttribute('aria-label', '移除标签 ' + label);
  button.textContent = label + ' ×';
  if (location.pathname !== '/archive' || !entry.closest('[data-review-row]')) return button;
  const url = new URL(location.href);
  url.hash = '';
  if (!url.searchParams.getAll('label').includes(label)) url.searchParams.append('label', label);
  url.searchParams.set('labelPanel', 'open');
  const link = document.createElement('a');
  link.className = 'chip label-text';
  link.dataset.archiveLabel = label;
  link.href = url.href;
  link.textContent = label;
  const group = document.createElement('span');
  group.className = 'archive-label-group';
  button.textContent = '×';
  group.append(link, button);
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

  async function change(action, label) {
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
      updateLabelChoices(result.choices);
      if (action === 'add') {
        add.reset();
        picker.open = false;
      }
      summary.focus({ preventScroll: true });
    } catch (error) { status.textContent = error.message || '标签保存失败'; }
    finally {
      for (const item of matching) for (const control of item.querySelectorAll('button, input')) control.disabled = false;
      updatingLabels.delete(eventId);
    }
  }

  add.addEventListener('submit', event => {
    event.preventDefault();
    const labels = selectedLabelValues(picker);
    if (!labels.length) {
      status.textContent = '请输入新标签或勾选已有标签';
      input.focus({ preventScroll: true });
      return;
    }
    void change('add', labels);
  });
  entry.addEventListener('click', event => {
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
document.addEventListener('history:append', event => {
  for (const row of event.detail) {
    for (const entry of row.querySelectorAll('[data-label-entry]')) bindEntryLabels(entry);
    for (const container of row.querySelectorAll('.feed-text')) renderSectionMath(container);
  }
});
document.addEventListener('click', event => {
  for (const picker of document.querySelectorAll('.label-add[open]')) {
    if (!event.composedPath().includes(picker)) picker.open = false;
  }
});
`;
