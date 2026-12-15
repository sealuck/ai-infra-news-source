import { folded, searchScore } from './search.js';

const scope = document.body.dataset.pagesList;
const params = new URL(location.href).searchParams;
const form = document.querySelector('[data-shared-filters]');
const fields = ['keyword', 'kind', 'topicId', 'organization', 'author', 'project', 'from', 'through'];
const column = document.querySelector('.listing-column');
const files = new Map();
let results = column.querySelector('[data-review-results]');
let pagination = column.querySelector('.history-pagination');
let next = pagination?.querySelector('[data-pages-next]');
let status = pagination?.querySelector('[data-history-status]');
let matches;
let offset = results?.children.length ?? 0;
let loading = false;
let needsReset = fields.some(name => params.get(name)) || params.has('label') || params.has('months');

function readData(name) {
  if (!files.has(name)) {
    files.set(name, fetch(new URL('./data/' + name + '.json', import.meta.url)).then(response => {
      if (!response.ok) throw new Error('Unable to read ' + name);
      return response.json();
    }).catch(error => {
      files.delete(name);
      throw error;
    }));
  }
  return files.get(name);
}

function syncNavigation() {
  const query = new URLSearchParams();
  for (const [key, value] of new FormData(form)) if (value) query.append(key, value);
  for (const link of document.querySelectorAll('.site-nav a')) {
    const url = new URL(link.href);
    url.search = query.toString();
    link.href = url;
  }
}

for (const name of [...fields, 'months']) {
  const field = form.elements.namedItem(name);
  if (field && params.has(name)) field.value = params.get(name);
}
for (const field of form.querySelectorAll('input[name="label"]')) {
  field.checked = params.getAll('label').some(label => folded(label) === folded(field.value));
}
const moreFilters = form.querySelector('.filter-more');
if (params.has('filterPanel')) moreFilters.open = params.get('filterPanel') === 'open';
// Initialize the shared pickers after restoring the static page's URL parameters.
await import('./app.js');
form.addEventListener('input', syncNavigation);
form.addEventListener('change', syncNavigation);
moreFilters.addEventListener('toggle', syncNavigation);
syncNavigation();

function historyRange(through, defaultMonths) {
  const end = params.get('through') || through;
  const requestedMonths = Number(params.get('months'));
  const months = Number.isInteger(requestedMonths) && requestedMonths > 0 ? requestedMonths : defaultMonths;
  const start = new Date(end + 'T00:00:00Z');
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - months);
  const last = new Date(start);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  start.setUTCDate(Math.min(day, last.getUTCDate()));
  return [params.get('from') || start.toISOString().slice(0, 10), end];
}

async function selectRecords() {
  const { records, through, defaultMonths, pageSize, includeLabels } = await readData(scope);
  const [start, end] = scope === 'history' ? historyRange(through, defaultMonths) : [params.get('from'), params.get('through')];
  const labels = includeLabels === false ? [] : params.getAll('label').map(folded);
  const topic = params.get('topicId');
  const kind = params.get('kind');
  const keyword = params.get('keyword') ?? '';
  const targetFields = ['organization', 'author', 'project'].filter(field => params.get(field));
  const inRange = row => (!start || row.date >= start) && (!end || row.date <= end);
  // Reprints are chronological. Use the first occurrence within the requested dates, once per revision.
  const dated = scope === 'history' ? records.map(row => {
    if (inRange(row)) return row;
    const issue = row.reprints?.find(inRange);
    return issue ? { ...row, ...issue } : row;
  }) : records;
  const selected = dated.filter(row => inRange(row)
    && (!topic || row.topics.includes(topic))
    && (kind !== 'paper' || row.kind === 'paper') && (kind !== 'other' || row.kind !== 'paper')
    && labels.every(label => row.labels.some(value => folded(value) === label))
    && targetFields.every(field => row.targets[field]?.includes(params.get(field))));
  return { pageSize, records: selected.map(row => ({ row, score: searchScore(keyword, row.title, row.text, row.eventId, row.revisionKey) }))
    .filter(hit => hit.score >= 0).sort((a, b) => {
      if (scope === 'archived') return 0;
      if (a.score !== b.score || scope !== 'history') return b.score - a.score;
      return b.row.date.localeCompare(a.row.date) || a.row.rank - b.row.rank;
    }).map(hit => hit.row) };
}

function preparePagination() {
  if (!pagination) {
    pagination = document.createElement('div');
    pagination.className = 'history-pagination';
    next = document.createElement('a');
    next.href = '#';
    next.dataset.pagesNext = '';
    next.textContent = '加载更多';
    status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.dataset.historyStatus = '';
    pagination.append(next, status);
    column.append(pagination);
  }
  next.href = '#';
  next.addEventListener('click', event => {
    event.preventDefault();
    void showPage();
  });
}

async function showPage() {
  if (loading) return;
  const reset = needsReset;
  loading = true;
  next.setAttribute('aria-disabled', 'true');
  status.textContent = '正在加载…';
  try {
    matches ??= await selectRecords();
    const start = reset ? 0 : offset;
    const page = matches.records.slice(start, scope === 'history' ? start + matches.pageSize : undefined);
    const fragments = await Promise.all(page.map(async record => (await readData(scope + '-' + record.chunk))[record.index]));
    const template = document.createElement('template');
    template.innerHTML = fragments.join('');
    const added = [...template.content.children];
    if (!results) {
      results = document.createElement('div');
      results.className = 'feed-list';
      results.dataset.reviewResults = '';
      column.querySelector(':scope > p.card')?.remove();
      pagination.before(results);
    }
    if (reset) results.replaceChildren();
    results.append(...added);
    if (reset && !added.length) {
      const empty = document.createElement('p');
      empty.className = 'card';
      empty.textContent = '当前筛选条件下没有条目。';
      results.append(empty);
    }
    if (added.length) {
      results.dispatchEvent(new CustomEvent('history:append', { bubbles: true, detail: added }));
      if (!reset && document.activeElement === next) {
        added[0].tabIndex = -1;
        added[0].focus({ preventScroll: true });
      }
    }
    offset = start + added.length;
    needsReset = false;
    next.hidden = offset >= matches.records.length;
    status.textContent = reset || added.length ? '' : '没有更多条目。';
  } catch {
    status.textContent = '加载失败，请重试。';
    next.hidden = false;
  } finally {
    next.removeAttribute('aria-disabled');
    loading = false;
  }
}

if (next || needsReset) {
  preparePagination();
  if (needsReset) {
    next.hidden = true;
    void showPage();
  }
}
