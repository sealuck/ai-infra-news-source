import { listingTransitionStyles, siteStyles } from './styles.js';
import { newsTitle } from '../core/news-title.js';
import type { EntryFigure } from '../app/news-figures.js';
import { beijingDate, type TimeEvidence } from '../core/time.js';
import { exactPublication } from '../core/news-digest.js';
import { folded } from '../core/search.js';
import { compactPaperAward, highlightedInstitutions, institutionDisplayNames, type PaperCredit, type ProjectOrganization } from '../app/paper-credits.js';
import { arxivAuthorText } from '../collectors/paper-author-sources.js';

type PageItem = {
  id: string; event_id: string; state: string; state_version: number; title: string; topic_id: string; hasDetail: boolean;
  date: unknown; included_on: unknown; report_section: unknown; archived_at: string | null; labels: string[]; kind: string;
  supplemented_on?: string;
  authors: string[]; affiliations: string[]; authorNotes: Map<string, PaperCredit>; published: TimeEvidence;
  projectOrganizations?: ProjectOrganization[];
  figure?: EntryFigure;
  blocks: { label?: string; text: string; background?: boolean }[];
  sources: { label: string; url: string }[];
};

export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, item => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[item]!);
}

export function paragraphs(value: string, inline: (value: string) => string = esc) {
  return value.split(/\n\s*\n/).filter(Boolean).map(paragraph => '<p>' + inline(paragraph) + '</p>').join('');
}

export function safeLink(url: unknown, label: unknown) {
  try {
    const link = new URL(String(url));
    if (link.protocol === 'https:') return '<a href="' + esc(link.href) + '" rel="noreferrer">' + esc(label) + '</a>';
  } catch { /* No link for unreadable source URLs. */ }
  return esc(label);
}

export function* readingLinks(value: string) {
  for (const link of value.matchAll(/\[([^\]\r\n]+)\]\((https:\/\/[^\s)]+)\)/g)) {
    const url = URL.parse(link[2]);
    if (url && !url.username && !url.password) {
      yield { url: url.href, label: link[1], start: link.index, end: link.index + link[0].length };
    }
  }
}

export function readingParagraphs(value: string) {
  return paragraphs(value, paragraph => {
    let cursor = 0;
    let body = '';
    for (const link of readingLinks(paragraph)) {
      body += esc(paragraph.slice(cursor, link.start)) + safeLink(link.url, link.label);
      cursor = link.end;
    }
    return body + esc(paragraph.slice(cursor));
  });
}


const navigation = [
  { path: '/inbox', label: '当日资讯', state: 'current' },
  { path: '/history', label: '历史资讯', state: 'history' },
  { path: '/archive', label: '已归档', state: 'archived' },
  { path: '/configure', label: '采集设置', state: 'configure' },
] as const;

function assistantPanel(query: string, context: string) {
  const archived = new URLSearchParams(query).get('scope') === 'archived';
  const placeholder = archived ? 'https://arxiv.org/…' : '哪些论文优化了 GPU 调度？';
  return '<button class="agent-launch" type="button" popovertarget="news-assistant" aria-label="资讯助手"'
    + ' aria-describedby="news-assistant-preview"><span class="agent-bubble" aria-hidden="true"></span></button>'
    + '<div class="agent-preview" id="news-assistant-preview" role="tooltip"><strong data-agent-preview-title>资讯助手</strong>'
    + '<span data-agent-preview-copy>检索资讯、整理归档或处理项目任务。</span></div>'
    + '<section class="agent-search" id="news-assistant" popover="manual" aria-labelledby="news-assistant-title" role="dialog">'
    + '<span class="agent-resize" data-agent-resize-edge="top" aria-hidden="true"></span>'
    + '<span class="agent-resize" data-agent-resize-edge="left" aria-hidden="true"></span>'
    + '<button type="button" class="agent-resize" data-agent-resize-edge="corner" aria-label="调整对话框大小" title="拖动调整大小，双击恢复默认"></button>'
    + '<header class="agent-heading"><div><h2 id="news-assistant-title">资讯助手</h2>'
    + (context ? '<div class="agent-context">' + context + '</div>' : '') + '</div>'
    + '<button type="button" class="agent-collapse" aria-label="收起资讯助手" popovertarget="news-assistant"'
    + ' popovertargetaction="hide"><span aria-hidden="true"></span></button></header>'
    + '<div class="agent-thread" role="log" aria-live="off" aria-label="对话记录" data-agent-thread>'
    + '<div class="agent-welcome"><p>想处理什么？</p><p>可以检索资讯、整理归档，也可以交给我一个项目任务。</p></div></div>'
    + '<span class="visually-hidden" role="status" data-agent-announcement></span>'
    + '<p class="agent-status" role="status"></p>'
    + '<form class="agent-composer" data-agent-search action="/api/agent-search?' + esc(query) + '" method="post">'
    + '<textarea name="question" rows="1" aria-label="给资讯助手发消息" title="Enter 发送，Shift+Enter 换行" placeholder="' + esc(placeholder) + '" maxlength="12000" required></textarea>'
    + '<button type="submit" aria-label="发送" title="发送（Enter）" aria-keyshortcuts="Enter"><span aria-hidden="true"></span></button></form></section>';
}

export function page(title: string, body: string, { math = false, titleActions = '', listQuery = '', titleKind,
  activeList, readOnly = false, assistantQuery = 'scope=archived', assistantContext = '' }: {
  math?: boolean; titleActions?: string; listQuery?: string; titleKind?: string; activeList?: (typeof navigation)[number]['state'];
  readOnly?: boolean; assistantQuery?: string; assistantContext?: string;
} = {}) {
  title = newsTitle(title, titleKind);
  const mathAssets = math ? '<link rel="stylesheet" href="/assets/katex/katex.min.css">'
    + '<script src="/assets/katex/katex.min.js" defer></script>'
    + '<script src="/assets/katex/contrib/auto-render.min.js" defer></script>' : '';
  const transitionStyles = activeList && readOnly
    ? '<style media="(prefers-reduced-motion: no-preference)">' + listingTransitionStyles + '</style>' : '';
  const heading = '<h1>' + esc(title) + '</h1>';
  const detail = Boolean(titleActions || titleKind);
  const titleBlock = detail ? '<div class="page-title">' + heading + titleActions + '</div>'
    : activeList ? '<h1 class="visually-hidden">' + esc(title) + '</h1>' : heading;
  const links = navigation.filter(item => !readOnly || item.state !== 'configure')
    .map(item => '<a href="' + esc(item.path + (item.state === 'configure' ? '' : listQuery)) + '"' + (item.state === activeList ? ' aria-current="page"' : '')
    + '>' + item.label + '</a>').join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' + esc(title)
    + ' · AI Infra</title>' + mathAssets + '<style>' + siteStyles + '</style>' + transitionStyles
    + '<script src="/app.js" defer></script></head>'
    + (activeList ? '<body class="listing-page">' : '<body>')
    + '<header class="masthead"><nav class="site-nav" aria-label="主导航"><strong class="site-brand"><span class="site-mark" aria-hidden="true"></span>AI Infra</strong>' + links + '</nav></header>'
    + (detail ? '<main class="detail-page">' : '<main>') + titleBlock + body + '</main>'
    + (readOnly ? '' : assistantPanel(assistantQuery, assistantContext)) + '</body></html>';
}

const categoryNames: Record<string, string> = {
  compiler: '编译器', runtime: '推理引擎', distributed: '分布式与通信',
  hardware: '硬件', models: '模型', infra: 'AI Infra',
};
const kindNames: Record<string, string> = { paper: '论文', release: '发布', technical_update: '技术进展' };

function labelText(label: string, archiveQuery?: string) {
  if (archiveQuery !== undefined) return archiveLabelLink(label, archiveQuery);
  return '<span class="chip label-text">' + esc(label) + '</span>';
}

function archiveLabelLink(label: string, listQuery: string) {
  const query = new URLSearchParams(listQuery);
  if (!query.getAll('label').some(value => folded(value) === folded(label))) query.append('label', label);
  query.set('labelPanel', 'open');
  return '<a class="chip label-text" data-archive-label="' + esc(label) + '" href="/archive?' + esc(query) + '">'
    + esc(label) + '</a>';
}

export function readOnlyLabels(labels: string[], archiveQuery?: string) {
  return labels.length ? '<div class="entry-labels" role="group" aria-label="条目标签">'
    + labels.map(label => labelText(label, archiveQuery)).join('') + '</div>' : '';
}

export function labelControls(eventId: string, labels: string[], archiveQuery?: string) {
  return '<div class="entry-labels" data-label-entry="' + esc(eventId) + '" role="group" aria-label="条目标签">'
    + '<div class="applied-labels" data-applied-labels>' + labels.map(label => {
      const chip = labelText(label, archiveQuery);
      const remove = '<button type="button" class="label-chip-remove secondary" data-remove-label="' + esc(label) + '" aria-label="移除标签 '
        + esc(label) + '">×</button>';
      return '<span class="label-chip-group">' + chip + remove + '</span>';
    }).join('') + '</div>'
    + '<details class="tag-add label-add"><summary>＋ 添加标签</summary><form class="tag-picker label-picker" data-label-add>'
    + labelPickerFields() + '</form></details><p role="status"></p></div>';
}

export function labelPickerFields(batch = false) {
  return '<div class="tag-picker-search"><input type="text" name="newLabels" aria-label="搜索或输入标签" placeholder="搜索或输入标签"'
    + ' title="' + (batch ? '多个标签用逗号分隔' : '按 Enter 添加新标签，多个标签用逗号分隔') + '" autocomplete="off" maxlength="610">'
    + '<button type="submit" class="secondary"' + (batch ? ' value="label" disabled' : '') + '>添加</button></div>'
    + '<div class="tag-picker-options" role="group" aria-label="已有标签" data-label-checklist></div>'
    + '<p class="muted" data-empty-labels hidden></p>';
}

export function labelChoices(labels: string[]) {
  return '<template id="available-labels" data-labels="' + esc(JSON.stringify(labels)) + '"></template>';
}

function creditList(credits: { label: string; names: string[]; render?: (name: string) => string }[], className: string) {
  const rows = credits.filter(credit => credit.names.length);
  return rows.length ? '<dl class="' + className + '">' + rows.map(credit => '<div><dt>' + esc(credit.label) + '</dt><dd>'
    + credit.names.map(credit.render ?? esc).join('、') + '</dd></div>').join('') + '</dl>' : '';
}

function institutionMatcher() {
  const highlightedInstitutionNames = new Set(highlightedInstitutions.map(name => name.toLowerCase()));
  const institutionNames = [...new Set([...highlightedInstitutionNames, ...institutionDisplayNames.keys()])];
  const institutionPattern = new RegExp(institutionNames.sort((a, b) => b.length - a.length).map(name => {
    const escaped = name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    return /[a-z]/i.test(name) ? '(?<![\\p{Script=Latin}\\p{N}])' + escaped + '(?![\\p{Script=Latin}\\p{N}])' : escaped;
  }).join('|'), 'giu');

  return { highlightedInstitutionNames, institutionPattern, rules: highlightedInstitutions };
}
let matcher = institutionMatcher();
function currentMatcher() {
  if (matcher.rules !== highlightedInstitutions) matcher = institutionMatcher();
  return matcher;
}
function institutionCredit(name: string) {
  const { highlightedInstitutionNames, institutionPattern } = currentMatcher();
  const display = institutionDisplayNames.get(name.trim().toLowerCase()) ?? name;
  let html = '';
  let cursor = 0;
  for (const match of display.matchAll(institutionPattern)) {
    const key = match[0].toLowerCase();
    // Short aliases can also be personal or place names, e.g. Ali Khan or 阿里地区.
    if ((key === 'ali' || key === '阿里') && display.trim().toLowerCase() !== key) continue;
    const institution = esc(institutionDisplayNames.get(key) ?? match[0]);
    html += esc(display.slice(cursor, match.index));
    html += highlightedInstitutionNames.has(key) ? '<strong class="paper-credit-institution">' + institution + '</strong>' : institution;
    cursor = match.index + match[0].length;
  }
  return html + esc(display.slice(cursor));
}

function newsAuthorCredit(name: string) {
  // Company bylines must match in full. People and handles may mention a company.
  const key = name.trim().toLowerCase();
  return key !== 'ali' && currentMatcher().highlightedInstitutionNames.has(key) ? institutionCredit(name) : esc(name);
}

const paperAuthorKey = (name: string) => arxivAuthorText(name).toLowerCase();

function cardPaperAwards(authors: string[], notes: Map<string, PaperCredit>) {
  const awards = new Map<string, { name: string; text: string; rank: number }>();
  const currentPaper = new Map<string, string>();
  for (const name of authors) {
    const note = notes.get(paperAuthorKey(name));
    if (!note?.awardInfo) continue;
    const { venue, year, name: award, position } = note.awardInfo;
    const text = compactPaperAward(note.awardInfo, note.forCurrentPaper);
    if (!text) continue;
    const key = JSON.stringify([venue, year, award, note.workIndex ?? [note.url, note.label]]);
    if (note.forCurrentPaper) {
      currentPaper.set(key, text);
      continue;
    }
    const rank = position === 'co-first' ? 1 : position ?? Infinity;
    const previous = awards.get(key);
    if (!previous || rank < previous.rank) awards.set(key, { name, text, rank });
  }
  return { byAuthor: new Map([...awards.values()].map(({ name, text }) => [name, text])), currentPaper: [...currentPaper.values()] };
}

export function paperCredits(authors: string[], affiliations: string[], notes: Map<string, PaperCredit>, presentation: 'card' | 'detail') {
  const awards = presentation === 'card' ? cardPaperAwards(authors, notes) : null;
  const awardMark = (text: string) => '<mark class="paper-credit-award">' + esc(text) + '</mark>';
  return creditList([
    { label: '作者', names: authors, render: name => {
      if (awards) {
        const award = awards.byAuthor.get(name);
        return award ? awardMark(name + ' ' + award) : esc(name);
      }
      const note = notes.get(paperAuthorKey(name));
      if (!note) return esc(name);
      const marked = '<strong class="paper-credit-name">' + esc(name) + '</strong>';
      return marked + ' <span class="paper-credit-note">（' + safeLink(note.url, note.label) + '）</span>';
    } },
    { label: '奖项', names: awards?.currentPaper ?? [], render: awardMark },
    { label: '机构', names: affiliations, render: institutionCredit },
  ], presentation === 'detail' ? 'paper-credits detail-credits' : 'feed-credits paper-credits');
}
function entryCard(row: PageItem, topicLabel: (id: string) => string, history: boolean, listQuery: string, readOnly: boolean) {
  row = { ...row, title: newsTitle(row.title, row.kind) };
  const domain = row.topic_id.split('/')[0];
  const category = row.topic_id === domain ? categoryNames[domain] ?? topicLabel(domain) : topicLabel(row.topic_id);
  const stamp = exactPublication(row.published);
  const publication = stamp ? '<time datetime="' + esc(row.published.precision === 'instant' ? row.published.utc : '')
    + '" title="' + esc(stamp) + '（北京时间）" aria-label="' + esc(stamp) + '（北京时间）">' + esc(stamp.slice(0, 10)) + '</time>'
    : row.date ? '<span>' + esc(row.date) + '</span>' : '';
  const meta = [
    history && row.included_on && row.included_on !== (stamp ? stamp.slice(0, 10) : row.date) ? '收录 ' + row.included_on : '',
    !readOnly && row.supplemented_on ? '补录 ' + row.supplemented_on
      : row.report_section ? (row.report_section === 'new' ? '本期新增' : '近期补充') : '',
  ].filter(Boolean).map(value => '<span>' + esc(value) + '</span>').join('');
  const archiveTime = row.archived_at ? '<time datetime="' + esc(row.archived_at) + '">归档 ' + beijingDate(row.archived_at) + '</time>' : '';
  const archiveQuery = row.archived_at ? listQuery : undefined;
  const paper = row.kind === 'paper';
  const credits = paper ? paperCredits(row.authors, row.affiliations, row.authorNotes, 'card') : creditList([
    { label: '作者', names: row.authors, render: newsAuthorCredit }, { label: '相关单位', names: row.affiliations, render: institutionCredit },
    { label: '项目机构', names: (row.projectOrganizations ?? []).map(org => org.name), render: name => {
      const organization = row.projectOrganizations?.find(org => org.name === name);
      return '<strong class="project-organization">' + safeLink(organization?.url, name) + '</strong>';
    } },
  ], 'feed-credits');
  const detailUrl = '/events/' + encodeURIComponent(row.event_id) + listQuery;
  const detailLink = row.hasDetail ? '<a class="feed-detail" aria-label="查看详情：' + esc(row.title) + '" href="' + esc(detailUrl) + '">详情</a>' : '';
  const archive = !readOnly && row.state !== 'archived'
    ? '<button class="secondary" form="review-list" type="submit" value="archive" aria-label="归档：' + esc(row.title) + '" data-single-review>归档</button>' : '';
  const titleActions = detailLink || archive ? '<div class="feed-title-actions">' + detailLink + archive + '</div>' : '';
  const selection = readOnly ? '' : '<label class="entry-select"><input type="checkbox" form="review-list" name="reviewItem" aria-label="选择 ' + esc(row.title)
    + '" value="' + esc(row.id) + '" data-version="' + row.state_version + '"></label>';
  return '<article class="card feed-entry' + (readOnly ? ' read-only-entry' : '') + '" id="review-' + esc(row.id) + '" data-review-row>'
    + '<div class="cardTitle">' + selection
    + '<div class="feed-heading"><div class="feed-badges"><span class="category-badge" data-domain="' + esc(domain) + '">' + esc(category) + '</span>'
    + (kindNames[row.kind] ? '<span class="kind-badge">' + esc(kindNames[row.kind]) + '</span>' : '') + '</div>'
    + '<div class="feed-title-row"><h2>' + esc(row.title) + '</h2>' + titleActions + '</div>'
    + (archive ? '<p class="status single-review-status" role="status"></p>' : '')
    + (publication || meta || archiveTime ? '<p class="muted feed-meta">' + publication + meta + archiveTime + '</p>' : '')
    + '</div></div>'
    + credits
    + feedCopy(row.blocks)
    + (row.figure ? feedFigure(row.figure, row.title, row.sources) : '')
    + '<footer class="feed-footer">' + (row.sources.length ? '<div class="feed-sources"><strong>来源</strong><ul>'
    + row.sources.map(source => '<li>' + safeLink(source.url, source.label) + '</li>').join('') + '</ul></div>' : '')
    + (readOnly ? readOnlyLabels(row.labels, archiveQuery) : labelControls(row.event_id, row.labels, archiveQuery)) + '</footer>'
    + '</article>';
}
function feedFigure(figure: EntryFigure, title: string, sources: PageItem['sources']) {
  const url = new URL(figure.source);
  const author = /^(?:www\.)?(?:x|twitter)\.com$/.test(url.hostname) && /^\/([\w]{1,15})\/status\//.exec(url.pathname);
  const credit = author ? '@' + author[1] : url.hostname.replace(/^www\./, '');
  const caption = sources.some(s => s.url === figure.source) ? ''
    : '<figcaption>图源 ' + safeLink(figure.source, credit) + '</figcaption>';
  return '<figure class="feed-figure"><a class="figure-preview" href="' + esc(figure.src) + '" target="_blank" rel="noreferrer"'
    + ' aria-label="放大查看：' + esc(title) + '"><img loading="lazy" decoding="async" src="' + esc(figure.src)
    + '" width="' + figure.width + '" height="' + figure.height + '" alt="' + esc(figure.description || title + '，原帖配图') + '"></a>'
    + caption + '</figure>';
}

function feedCopy(blocks: PageItem['blocks']) {
  const render = (block: PageItem['blocks'][number]) => (block.label ? '<h3>' + esc(block.label) + '</h3>' : '') + paragraphs(block.text);
  const background = blocks.find(block => block.background);
  const work = blocks.filter(block => !block.background).map(render).join('');
  return background
    ? '<div class="feed-text"><section class="feed-background">' + render(background) + '</section>'
      + (work ? '<div class="feed-work">' + work + '</div>' : '') + '</div>'
    : '<div class="feed-text">' + work + '</div>';
}

export function cards(rows: PageItem[], topicLabel: (id: string) => string, history = false, listQuery = '', readOnly = false) {
  if (!rows.length) return '<p class="card">当前筛选条件下没有条目。</p>';
  return rows.map(row => entryCard(row, topicLabel, history, listQuery, readOnly)).join('');
}

export const client = `
onPage(document, 'click', event => {
  const link = event.target.closest?.('.figure-preview');
  if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const modal = document.createElement('dialog');
  modal.className = 'figure-viewer';
  modal.setAttribute('aria-label', link.getAttribute('aria-label'));
  const image = link.querySelector('img').cloneNode();
  image.loading = 'eager';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '关闭';
  const full = document.createElement('a');
  full.href = link.href;
  full.target = '_blank';
  full.rel = 'noreferrer';
  full.textContent = '查看原图';
  const tools = document.createElement('div');
  tools.append(full, close);
  modal.append(image, tools);
  modal.addEventListener('click', e => { if (e.target !== full) modal.close(); });
  modal.addEventListener('close', () => modal.remove(), { once: true });
  document.querySelector('main').append(modal);
  modal.showModal();
});
function hideBrokenFigure(img) {
  if (img?.matches?.('.figure-preview img')) img.closest('.feed-figure').hidden = true;
}
onPage(document, 'error', event => hideBrokenFigure(event.target), { capture: true });
for (const img of document.querySelectorAll('.figure-preview img')) {
  if (img.complete && !img.naturalWidth) hideBrokenFigure(img);
}

const reviewMessages = {
  archive: '已归档', restore: '已取消归档', delete: '已删除',
};
function restoredLinks(status, links) {
  if (!links.length) return;
  if (links.length === 1) {
    links[0].textContent = '查看已恢复条目';
    status.append(' ', links[0]);
    return;
  }
  const group = document.createElement('details');
  const heading = document.createElement('summary');
  heading.textContent = '查看已恢复条目';
  group.append(heading);
  for (const link of links) {
    const row = document.createElement('div');
    row.append(link);
    group.append(row);
  }
  status.append(group);
}
for (const form of document.querySelectorAll('form[data-review]')) {
  const message = form.querySelector('[role=status]');
  const results = form.dataset.review === 'list' ? document.querySelector('[data-review-results]') : null;
  const batchActions = form.querySelector('[data-review-actions]');
  const batchButtons = [...batchActions?.querySelectorAll('button[type=submit]') ?? []];
  const batchPicker = form.querySelector('[data-batch-labels]');
  const batchLabel = batchPicker?.querySelector('[name=newLabels]');
  const countButton = form.querySelector('.batch-count');
  const selectionList = form.querySelector('#batch-selection');
  const selectedRows = new Map();
  let saving = false;
  function syncBatchActions() {
    for (const button of batchButtons) button.disabled = saving || !selectedRows.size || (button.value === 'label' && !selectedLabelValues(batchPicker).length);
  }
  function syncSelection() {
    if (!results) return;
    // Keep the card checkboxes authoritative, including restored pages and partial saves.
    for (const [input, row] of selectedRows) {
      if (input.checked && results.contains(input)) continue;
      row.remove();
      selectedRows.delete(input);
    }
    for (const input of results.querySelectorAll('input[name=reviewItem]:checked')) {
      if (selectedRows.has(input)) continue;
      const card = input.closest('[data-review-row]');
      const title = card.querySelector('h2').textContent;
      const row = document.createElement('li');
      const jump = document.createElement('a');
      jump.href = '#' + card.id;
      jump.textContent = title;
      jump.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        selectionList.querySelector('[aria-current]')?.removeAttribute('aria-current');
        jump.setAttribute('aria-current', 'location');
        card.tabIndex = -1;
        card.focus({ preventScroll: true });
        window.scrollBy(0, card.getBoundingClientRect().top - form.getBoundingClientRect().height - 8);
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', '取消选择 ' + title);
      remove.addEventListener('click', () => {
        const next = row.nextElementSibling ?? row.previousElementSibling;
        input.click();
        (next?.querySelector('button') ?? input).focus({ preventScroll: true });
      });
      row.append(jump, remove);
      selectedRows.set(input, row);
      // Append in selection order without moving the user's current reading position.
      selectionList.append(row);
    }
    batchActions.hidden = !selectedRows.size;
    countButton.textContent = '已选 ' + selectedRows.size + ' 条';
    syncBatchActions();
  }
  if (results) {
    countButton.addEventListener('click', () => {
      selectionList.hidden = !selectionList.hidden;
      countButton.setAttribute('aria-expanded', String(!selectionList.hidden));
    });
    results.addEventListener('change', event => {
      if (event.target.matches('input[name=reviewItem]')) syncSelection();
    });
    batchPicker?.addEventListener('input', syncBatchActions);
    batchLabel?.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      const button = batchButtons.find(button => button.value === 'label');
      if (!button.disabled) form.requestSubmit(button);
    });
    onPage(window, 'pageshow', syncSelection);
    syncSelection();
  }
  let retry = null;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || !event.submitter || event.submitter.disabled) return;
    const controls = [...form.elements];
    const single = event.submitter.hasAttribute('data-single-review') ? event.submitter.closest('[data-review-row]') : null;
    const moveFocus = single && document.activeElement === event.submitter;
    const adjacent = moveFocus && (single.nextElementSibling ?? single.previousElementSibling);
    const feedback = single?.querySelector('.single-review-status') ?? message;
    const marked = single
      ? [single.querySelector('input[name=reviewItem]')]
      : controls.filter(input => input.name === 'reviewItem' && (input.type === 'hidden' || input.checked));
    if (!marked.length) { message.textContent = '请至少选择一条。'; return; }
    const action = event.submitter.value;
    if (action === 'label') {
      saving = true;
      syncBatchActions();
      feedback.textContent = '正在添加标签…';
      try {
        const count = await applyBatchLabels(marked, selectedLabelValues(batchPicker));
        clearLabelPicker(batchPicker);
        feedback.textContent = '已给 ' + count + ' 条资讯添加标签。';
      } catch (error) { feedback.textContent = error.message || '标签保存失败'; }
      finally {
        saving = false;
        syncBatchActions();
        batchLabel.focus({ preventScroll: true });
      }
      return;
    }
    if (action === 'delete' && !window.confirm('删除所选 ' + marked.length + ' 条？这些条目的归档、编辑和评论将被清除。')) return;

    const note = form.querySelector('input[name=note]')?.value ?? '';
    const selection = marked.map(item => ({ itemId: item.value, expectedVersion: Number(item.dataset.version) }));
    const key = JSON.stringify({ selection, note, action });
    const requests = retry?.key === key ? retry.requests
      : selection.map(item => ({ ...item, requestId: crypto.randomUUID(), action, note }));
    retry = { key, requests };
    const buttons = controls.filter(control => control.type === 'submit');
    saving = true;
    for (const button of buttons) button.disabled = true;
    feedback.textContent = '正在保存…';
    try {
      const response = await fetch('/api/review/decisions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: requests }),
      });
      const output = await response.json();
      if (!response.ok) throw new Error(output.error);
      const failed = [];
      const restored = [];
      let saved = 0;
      for (const [index, item] of output.items.entries()) {
        if (item.ok) {
          saved++;
          const row = marked[index].closest('[data-review-row]');
          if (item.restoredUrl) {
            const link = document.createElement('a');
            link.href = item.restoredUrl;
            link.textContent = row?.querySelector('h2')?.textContent || '条目 ' + (index + 1);
            restored.push(link);
          }
          row?.remove();
        } else failed.push(item.error);
      }
      if (saved && form.isConnected && form.dataset.review === 'detail') {
        if (action === 'delete') {
          location.assign(document.querySelector('.site-nav a[href^="/archive"]')?.href ?? '/archive');
          return;
        }
        const response = await fetch(location.href, { signal });
        if (!response.ok) throw new Error(reviewMessages[action] + '，但页面更新失败。');
        const page = new DOMParser().parseFromString(await response.text(), 'text/html');
        const current = document.querySelector('main');
        const next = page.querySelector('main');
        if (!next) throw new Error(reviewMessages[action] + '，但页面更新失败。');
        if (signal.aborted || !form.isConnected) return;
        const scroll = window.scrollY;
        const oldRevisions = current.querySelector('.previous-revisions');
        const newRevisions = next.querySelector('.previous-revisions');
        if (oldRevisions?.open && newRevisions) newRevisions.open = true;
        const status = next.querySelector('form[data-review] [role=status]');
        if (status) {
          status.textContent = reviewMessages[action];
          restoredLinks(status, restored);
        }
        current.replaceWith(next);
        window.scrollTo(0, scroll);
        mountPage();
        return;
      }
      const remaining = results?.querySelectorAll('[data-review-row]').length;
      if (results && remaining === 0) {
        const empty = document.createElement('p');
        empty.className = 'card';
        empty.textContent = '当前筛选条件下没有条目。';
        if (!document.querySelector('[data-history-next]:not([hidden])')) results.replaceChildren(empty);
      }
      message.textContent = [saved ? reviewMessages[action] + ' ' + saved + ' 条。' : '', ...new Set(failed)].filter(Boolean).join(' ');
      restoredLinks(message, restored);
      if (single && !saved) feedback.textContent = message.textContent;
    } catch (error) { feedback.textContent = error.message || '保存失败'; }
    finally {
      saving = false;
      for (const button of buttons) button.disabled = false;
      syncSelection();
      if (moveFocus && form.isConnected && document.activeElement === document.body) {
        const target = single.isConnected ? event.submitter : adjacent?.querySelector('[data-single-review]')
          ?? document.querySelector('[data-history-next]:not([hidden])') ?? message;
        if (target === message) message.tabIndex = -1;
        target.focus();
      }
    }
  });
}

const historyNext = document.querySelector('[data-history-next]');
if (historyNext) {
  const results = document.querySelector('[data-review-results]');
  const status = document.querySelector('[data-history-status]');
  let loading = false;
  historyNext.addEventListener('click', async event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (loading) return;
    loading = true;
    historyNext.setAttribute('aria-disabled', 'true');
    status.textContent = '正在加载…';
    try {
      const url = new URL(historyNext.href);
      url.pathname = '/api/history/page';
      const response = await fetch(url);
      if (!response.ok) throw new Error();
      const { html, next } = await response.json();
      const template = document.createElement('template');
      template.innerHTML = html;
      const existing = new Set([...results.querySelectorAll('[data-review-row]')].map(row => row.id));
      const added = [...template.content.children].filter(row => !existing.has(row.id));
      results.append(...added);
      if (added.length) {
        results.dispatchEvent(new CustomEvent('history:append', { bubbles: true, detail: added }));
        added[0].tabIndex = -1;
        if (document.activeElement === historyNext) added[0].focus({ preventScroll: true });
      }
      if (next) historyNext.setAttribute('href', next);
      else historyNext.hidden = true;
      status.textContent = added.length ? '' : '没有更多条目。';
    } catch { status.textContent = '加载失败，请重试。'; }
    finally {
      loading = false;
      historyNext.removeAttribute('aria-disabled');
    }
  });
}
`;
