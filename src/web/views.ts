import { listingTransitionStyles, siteStyles } from './styles.js';
import { newsTitle } from '../core/news-title.js';
import { beijingDate, type TimeEvidence } from '../core/time.js';
import { exactPublication } from '../core/news-digest.js';
import { folded } from '../core/search.js';

type PageItem = {
  id: string; event_id: string; state: string; state_version: number; title: string; topic_id: string; hasDetail: boolean;
  date: unknown; included_on: unknown; report_section: unknown; archived_at: string | null; labels: string[]; kind: string;
  authors: string[]; affiliations: string[]; published: TimeEvidence;
  blocks: { label?: string; text: string; background?: boolean }[];
  sources: { label: string; url: string }[];
};

export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, item => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[item]!);
}

export function paragraphs(value: string, inline: (value: string) => string = esc) {
  return value.split(/\n\s*\n/).filter(Boolean).map(paragraph => '<p>' + inline(paragraph) + '</p>').join('');
}


export const zoteroClient = `
for (const zoteroPanel of document.querySelectorAll('[data-zotero-panel]')) {
  const message = zoteroPanel.querySelector('[role=status]');
  const save = zoteroPanel.querySelector('button');
  const eventId = zoteroPanel.dataset.eventId;
  async function refresh() {
    try {
      const response = await fetch('/api/zotero/status?eventId=' + encodeURIComponent(eventId));
      const state = await response.json();
      if (!response.ok) throw new Error(state.error);
      if (state.state === 'saved') {
        message.textContent = '已保存到 Zotero · 条目标识 ' + state.itemKey;
        save.disabled = true;
      } else {
        const waiting = state.state === 'writing' || state.state === 'uncertain';
        message.textContent = state.status === 'ready' && !waiting ? '' : (state.lastMessage || state.message);
        save.textContent = waiting ? '核对 Zotero 条目' : '保存到 Zotero';
        save.disabled = state.status !== 'ready';
      }
    } catch (error) {
      message.textContent = error.message || '连接检查失败';
      save.disabled = true;
    }
  }
  save.addEventListener('click', async () => {
    save.disabled = true;
    message.textContent = '检查已有条目。如 Zotero 弹出授权窗口，请在那里确认。';
    try {
      const response = await fetch('/api/zotero/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      message.textContent = '已保存到 Zotero · 条目标识 ' + result.itemKey;
    } catch (error) {
      await refresh();
      message.textContent = error.message || '保存失败';
    }
  });
  if (zoteroPanel.tagName === 'DETAILS') {
    zoteroPanel.addEventListener('toggle', () => { if (zoteroPanel.open) void refresh(); });
  } else void refresh();
}
`;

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

export function page(title: string, body: string, { math = false, titleActions = '', listQuery = '', titleKind, activeList, readOnly = false }: {
  math?: boolean; titleActions?: string; listQuery?: string; titleKind?: string; activeList?: (typeof navigation)[number]['state']; readOnly?: boolean;
} = {}) {
  title = newsTitle(title, titleKind);
  const mathAssets = math ? '<link rel="stylesheet" href="/assets/katex/katex.min.css">'
    + '<script src="/assets/katex/katex.min.js" defer></script>'
    + '<script src="/assets/katex/contrib/auto-render.min.js" defer></script>' : '';
  const transitionStyles = activeList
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
    + (detail ? '<main class="detail-page">' : '<main>') + titleBlock + body + '</main></body></html>';
}

const categoryNames: Record<string, string> = {
  compiler: '编译器', runtime: '推理引擎', distributed: '分布式与通信',
  hardware: '硬件', models: '模型', infra: 'AI Infra',
};
const kindNames: Record<string, string> = { paper: '论文', release: '发布', technical_update: '技术进展' };

function archiveLabelLink(label: string, listQuery: string) {
  const query = new URLSearchParams(listQuery);
  if (!query.getAll('label').some(value => folded(value) === folded(label))) query.append('label', label);
  query.set('labelPanel', 'open');
  return '<a class="chip label-text" data-archive-label="' + esc(label) + '" href="/archive?' + esc(query) + '">'
    + esc(label) + '</a>';
}

export function readOnlyLabels(labels: string[], archiveQuery?: string) {
  return labels.length ? '<div class="entry-labels" role="group" aria-label="条目标签">'
    + labels.map(label => archiveQuery === undefined ? '<span class="chip label-text">' + esc(label) + '</span>'
      : archiveLabelLink(label, archiveQuery)).join('') + '</div>' : '';
}

export function labelControls(eventId: string, labels: string[], archiveQuery?: string) {
  return '<div class="entry-labels" data-label-entry="' + esc(eventId) + '" role="group" aria-label="条目标签">'
    + '<div class="applied-labels" data-applied-labels>' + labels.map(label => {
      const remove = '<button type="button" class="chip secondary" data-remove-label="' + esc(label) + '" aria-label="移除标签 '
        + esc(label) + '">' + (archiveQuery === undefined ? esc(label) + ' ×' : '×') + '</button>';
      return archiveQuery === undefined ? remove : '<span class="archive-label-group">' + archiveLabelLink(label, archiveQuery) + remove + '</span>';
    }).join('') + '</div>'
    + '<details class="label-add"><summary>＋ 添加标签</summary><form class="label-picker" data-label-add>'
    + labelPickerFields() + '<button type="submit">添加标签</button></form></details><p role="status"></p></div>';
}

export function labelPickerFields() {
  return '<label class="label-picker-input">新标签<input type="text" name="newLabels" placeholder="多个标签用逗号分隔" maxlength="610"></label>'
    + '<fieldset><legend>已有标签</legend><div class="label-checklist" data-label-checklist></div>'
    + '<p class="muted" data-empty-labels hidden></p></fieldset>';
}

export function labelChoices(labels: string[]) {
  return '<template id="available-labels" data-labels="' + esc(JSON.stringify(labels)) + '"></template>';
}

function zoteroPanel(eventId: string) {
  return '<details class="zotero-card" data-zotero-panel data-event-id="' + esc(eventId) + '"><summary>Zotero</summary>'
    + '<button type="button" disabled>保存到 Zotero</button><p role="status" class="muted">正在检测连接。</p></details>';
}

export function creditList(credits: { label: string; names: string[] }[], className: string) {
  const rows = credits.filter(credit => credit.names.length);
  return rows.length ? '<dl class="' + className + '">' + rows.map(credit => '<div><dt>' + esc(credit.label) + '</dt><dd>'
    + esc(credit.names.join('、')) + '</dd></div>').join('') + '</dl>' : '';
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
    row.report_section ? (row.report_section === 'new' ? '本期新增' : '近期补充') : '',
  ].filter(Boolean).map(value => '<span>' + esc(value) + '</span>').join('');
  const archiveTime = row.archived_at ? '<time datetime="' + esc(row.archived_at) + '">归档 ' + beijingDate(row.archived_at) + '</time>' : '';
  const archiveQuery = row.archived_at ? listQuery : undefined;
  const paper = row.kind === 'paper';
  const credits = creditList([
    { label: '作者', names: row.authors },
    { label: paper ? '机构' : '相关单位', names: row.affiliations },
  ], paper ? 'feed-credits paper-credits' : 'feed-credits');
  const detailUrl = '/events/' + encodeURIComponent(row.event_id) + listQuery;
  const detailLink = row.hasDetail ? '<a class="feed-detail" aria-label="查看详情：' + esc(row.title) + '" href="' + esc(detailUrl) + '">详情</a>' : '';
  const archive = !readOnly && row.state !== 'archived'
    ? '<button class="secondary" form="review-list" type="submit" value="archive" data-single-review>归档</button>' : '';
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
    + '<footer class="feed-footer">' + (row.sources.length ? '<div class="feed-sources"><strong>来源</strong><ul>'
      + row.sources.map(source => '<li>' + safeLink(source.url, source.label) + '</li>').join('') + '</ul></div>' : '')
    + (readOnly ? readOnlyLabels(row.labels, archiveQuery) : labelControls(row.event_id, row.labels, archiveQuery)) + '</footer>'
    + (!readOnly && !row.hasDetail && row.state === 'archived' && /^arxiv:\d{4}\.\d{4,5}$/.test(row.event_id) ? zoteroPanel(row.event_id) : '')
    + '</article>';
}

function feedCopy(blocks: PageItem['blocks']) {
  const render = (block: PageItem['blocks'][number]) =>
    (block.label ? '<h3>' + esc(block.label) + '</h3>' : '') + paragraphs(block.text);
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
const reviewMessages = {
  archive: '已归档', restore: '已取消归档', delete: '已删除',
};
for (const form of document.querySelectorAll('form[data-review]')) {
  const message = form.querySelector('[role=status]');
  const results = form.dataset.review === 'list' ? document.querySelector('[data-review-results]') : null;
  const batchActions = form.querySelector('[data-review-actions]');
  const batchButtons = [...batchActions?.querySelectorAll('button[type=submit]') ?? []];
  const batchPicker = form.querySelector('[data-batch-labels]');
  const batchLabel = batchPicker?.querySelector('[name=newLabels]');
  let saving = false;
  function syncBatchActions() {
    const selected = results?.querySelector('input[name=reviewItem]:checked');
    if (batchActions) batchActions.hidden = !selected;
    for (const button of batchButtons) button.disabled = saving || !selected || (button.value === 'label' && !selectedLabelValues(batchPicker).length);
  }
  if (results) {
    results.addEventListener('change', syncBatchActions);
    batchPicker?.addEventListener('input', syncBatchActions);
    batchLabel?.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      const button = batchButtons.find(button => button.value === 'label');
      if (!button.disabled) form.requestSubmit(button);
    });
    window.addEventListener('pageshow', syncBatchActions);
    syncBatchActions();
  }
  let retry = null;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || !event.submitter || event.submitter.disabled) return;
    const controls = [...form.elements];
    const single = event.submitter.hasAttribute('data-single-review') ? event.submitter.closest('[data-review-row]') : null;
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
      let saved = 0;
      for (const [index, item] of output.items.entries()) {
        if (item.ok) {
          saved++;
          marked[index].closest('[data-review-row]')?.remove();
        } else failed.push(item.error);
      }
      if (saved && form.dataset.review === 'detail') {
        if (action === 'delete') location.assign(document.querySelector('.site-nav a[href^="/archive"]')?.href ?? '/archive');
        else location.reload();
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
      if (single && !saved) feedback.textContent = message.textContent;
    } catch (error) { feedback.textContent = error.message || '保存失败'; }
    finally {
      saving = false;
      for (const button of buttons) button.disabled = false;
      syncBatchActions();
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
      status.textContent = added.length ? '已加载 ' + added.length + ' 条。' : '没有更多条目。';
    } catch { status.textContent = '加载失败，请重试。'; }
    finally {
      loading = false;
      historyNext.removeAttribute('aria-disabled');
    }
  });
}
`;
