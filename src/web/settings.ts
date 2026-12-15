import type { DatabaseSync } from 'node:sqlite';
import { awardStatus } from '../app/award-updates.js';
import { root } from '../db/connection.js';
import { paperDirections, paperMergeSuggestions } from '../app/paper-interests.js';
import { keywordReplayText } from '../app/paper-backtest.js';
import { setupComparison } from '../app/keyword-comparison.js';
import { editableWatchTargets, watchNoteReferences } from '../app/watch-settings.js';
import { arxivWatchPaper, listWatchProposals } from '../app/watch-proposals.js';
import { hash } from '../core/json.js';
import { trackedRepository } from '../core/paper-code.js';
import { pendingRepositories, trackedRepositories } from '../app/repository-tracking.js';
import { trackingCategories } from '../app/tracking-categories.js';
import { llmBackend } from '../app/llm-assessment.js';
import { modelEnvironment, modelProviders, rememberedModelProfiles } from '../app/model-preference.js';
import { setupPageTitle, setupSelection, setupSnapshot, type analyzeSetup } from '../app/collection-setup.js';
import { collectionSetupForm } from './collection-setup.js';
import { esc, page, safeLink } from './views.js';

const kinds = { person: '作者', organization: '组织' };
const watchProjectPresets = ['PyTorch', 'Apache TVM', 'Triton', 'LLVM / MLIR', 'vLLM', 'SGLang'];
type WatchTarget = ReturnType<typeof editableWatchTargets>[number];
type PaperDirection = ReturnType<typeof paperDirections>[number];
type PaperTopic = PaperDirection['rules'][number];

const hasWatchAccount = (target: WatchTarget) => target.identities.some(identity => identity.namespace === 'x');
export const watchTargetConfigured = (target: WatchTarget) => target.arxivEnabled || hasWatchAccount(target)
  || Boolean(target.arxivName && target.arxivTracking !== undefined);

const hidden = (name: string, value: string) => '<input type="hidden" name="' + name + '" value="' + esc(value) + '">';
const checked = (value: boolean) => value ? ' checked' : '';
const saveStatus = (saved = false) => '<span class="repository-save-status" data-settings-status role="status">' + (saved ? '已保存' : '') + '</span>';
const watchPath = '/configure?tab=watch';
export const watchCandidatesPath = watchPath + '&view=candidates';

const paperSource = (paper?: { id: string; title: string } | null) => paper
  ? '<p class="tracking-source">来源论文 <a href="/events/' + encodeURIComponent(paper.id) + '">' + esc(paper.title) + '</a></p>' : '';
const trackingNote = (note: string, placeholder: string) =>
  '<textarea class="tracking-note" name="note" aria-label="备注" rows="2" maxlength="1200" placeholder="'
  + esc(placeholder) + '">' + esc(note) + '</textarea>';
const removeButton = (label: string, confirmation?: string) =>
  '<button class="secondary danger" type="submit" name="action" value="remove" formnovalidate'
  + (confirmation ? ' data-confirm-remove="' + esc(confirmation) + '"' : '') + '>'
  + esc(label) + '</button>';

const githubIcon = '<svg class="repository-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">'
  + '<path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

function candidateRows(proposals: ReturnType<typeof listWatchProposals>, query: string) {
  return proposals.map(candidate => {
    const archivedTitle = /^来自你归档的「(.+)」。$/s.exec(candidate.reason)?.[1];
    const title = candidate.evidenceTitle ?? archivedTitle;
    const url = candidate.evidenceUrl ?? candidate.url;
    const source = title && (url.startsWith('/events/')
      ? '<a href="' + esc(url) + '">' + esc(title) + '</a>' : safeLink(url, title));
    const sourceLabel = archivedTitle
      ? (candidate.paperName ? '归档论文' : '归档资讯') : candidate.evidenceLabel;
    const position = candidate.paperAuthorPosition
      ? ' <small class="candidate-author-position muted">第 ' + esc(candidate.paperAuthorPosition) + ' 作者</small>' : '';
    return '<article id="candidate-' + esc(candidate.id) + '" class="settings-candidate">'
      + '<h3>' + esc(candidate.paperName ?? candidate.name) + position + '</h3>'
      + (archivedTitle ? '' : '<p>' + (candidate.pendingX
        ? safeLink('https://x.com/' + candidate.pendingX.handle, '@' + candidate.pendingX.handle) + ' · ' : '') + esc(candidate.reason) + '</p>')
      + '<form method="post" data-settings-save action="/watchlist' + (query ? '?q=' + encodeURIComponent(query) : '')
      + '" class="settings-save watch-candidate-form">' + hidden('id', candidate.id)
      + (source ? '<p class="tracking-source">' + (sourceLabel ? sourceLabel + ' · ' : '') + source + '</p>' : '')
      + saveStatus() + '<div class="settings-actions"><button type="submit" name="action" value="'
      + (candidate.pendingX ? 'confirm-x">确认账号并关注' : 'approve">加入关注') + '</button>'
      + '<button type="submit" class="secondary" name="action" value="skip">略过</button></div></form></article>';
  }).join('');
}

function watchChannels(x: boolean, arxiv: boolean, showArxiv: boolean) {
  return hidden('watchChannels', '1') + '<fieldset class="watch-channels"><legend class="visually-hidden">采集来源</legend>'
    + '<label class="filter-checkbox"><input type="checkbox" name="enabled" value="1"' + checked(x) + '>X 动态</label>'
    + (showArxiv ? '<label class="filter-checkbox" data-watch-author><input type="checkbox" name="arxivEnabled" value="1"'
      + checked(arxiv) + '>arXiv 论文</label>' : '') + '</fieldset>';
}

function createAction(label: string, form: string, open: boolean, group: string) {
  return '<details id="' + group + '-new" class="settings-create" name="' + group + '"' + (open ? ' open' : '') + '><summary>' + esc(label) + '</summary>' + form + '</details>';
}

function trackingActions(label: string, options: { enabled: boolean; saved: boolean; leading?: string }, remove = '') {
  return '<div class="settings-save">' + (options.enabled ? hidden('enabled', '1') : '') + (options.leading ?? '') + saveStatus(options.saved)
    + '<div class="settings-actions"><button type="submit">' + esc(label) + '</button>' + remove + '</div></div>';
}

function trackingTagChip(key: string, kind: string, persisted = false) {
  const label = esc(trackingCategories.get(key) ?? key);
  return '<span class="label-chip-group"' + (persisted ? ' data-persisted-tracking-tag' : '') + '>'
    + hidden('category', key) + '<span class="chip tracking-tag">' + label + '</span>'
    + '<button type="button" class="label-chip-remove secondary" data-remove-tracking-tag aria-label="移除' + kind + ' ' + label + '">×</button></span>';
}

function trackingTagFields(kind: string, selected: string[], draft: URLSearchParams | undefined, persisted: boolean) {
  const prompt = '搜索或输入' + kind;
  return '<fieldset class="tracking-tags" data-tracking-tags="' + kind + '"><legend class="visually-hidden">' + kind + '</legend>'
    + (draft?.getAll('category') ?? selected).map(key => trackingTagChip(key, kind, persisted && selected.includes(key))).join('')
    + hidden('customCategory', '')
    + '<details class="tag-add" data-tracking-tag-add><summary>＋ ' + kind + '</summary>'
    + '<div class="tag-picker"><div class="tag-picker-search">'
    + '<input type="text" data-tracking-tag-input autocomplete="off" maxlength="300" aria-label="' + prompt + '" placeholder="'
    + prompt + '" title="多个标签用逗号分隔" value="' + esc(draft?.get('customCategory') ?? '') + '">'
    + '<button type="button" class="secondary" data-add-tracking-tag>添加</button></div>'
    + '<div class="tag-picker-options" data-tracking-tag-options></div></div></details></fieldset>';
}

function trackingTagTemplates(options: string[], colors: Map<string, number>) {
  return '<template id="tracking-tag-chip">' + trackingTagChip('', '') + '</template><template id="tracking-tag-names">'
    + options.map(key => '<button type="button" data-tracking-tag-option="' + esc(key) + '">'
      + trackingBadges([key], colors) + '</button>').join('') + '</template>';
}

function watchForm(target?: WatchTarget, draft?: URLSearchParams, keyword = '', saved = false, awaitingSource = false) {
  const field = (name: string, fallback = '') => esc(draft?.get(name) ?? fallback);
  const stored = watchNoteReferences(target?.note ?? '', target);
  const draftNote = draft?.get('note');
  const edited = draftNote == null ? undefined : watchNoteReferences(draftNote, target);
  const note = edited?.note ?? stored.note;
  const paperName = (id: string) => edited?.references.get(id)?.title ?? stored.references.get(id)?.title;
  const origin = target?.originLink;
  const originPaper = arxivWatchPaper(origin?.href ?? '');
  const originTitle = originPaper && paperName(originPaper);
  const originHref = originTitle && origin?.href.startsWith('/') ? 'https://arxiv.org/abs/' + originPaper : origin?.href;
  const source = origin && originHref ? (originTitle ? '' : esc(origin.label) + ' ') + '<a href="' + esc(originHref) + '"'
    + (originHref.startsWith('/') ? '' : ' target="_blank" rel="noopener noreferrer"') + '>'
    + esc(originTitle ? originTitle + ' 原论文' : origin.title) + '</a>' : '';
  const paperId = target?.arxivPaper;
  const paperTitle = paperId && paperName(paperId);
  const paperUrl = paperId ? 'https://arxiv.org/abs/' + encodeURIComponent(paperId) : '';
  const evidence = paperUrl && originPaper !== paperId ? '<a href="' + paperUrl
    + '" target="_blank" rel="noopener noreferrer">' + esc(paperTitle ? paperTitle + ' 原论文' : target?.arxivTitle || '查看署名依据') + '</a>' : '';
  const website = URL.parse(target?.website ?? '');
  const listedWebsite = website && (URL.parse(originHref ?? '')?.href === website.href
    || [...note.matchAll(/https:\/\/[^\s<>()\[\]"，。；]+/g)].some(([url]) => URL.parse(url)?.href === website.href));
  const homepage = website && !listedWebsite ? safeLink(website.href, '个人主页') : '';
  const references = [source, evidence, homepage].filter(Boolean).join(' · ');
  const accounts = '<div class="settings-fields watch-account-fields">'
    + '<label>组织<input name="organization" maxlength="180" value="' + field('organization', target?.organization) + '"></label>'
    + '<label>X 用户名<input name="x" maxlength="320" title="多个用户名用逗号分隔" placeholder="@username"'
    + ' value="' + field('x', target?.identities.filter(item => item.namespace === 'x').map(item => '@' + item.value).join(', ')) + '"></label>'
    + '</div>';
  const person = !target || target.kind === 'person';
  const xEnabled = draft?.has('watchChannels') ? draft.has('enabled') : target ? hasWatchAccount(target) && target.trackingEnabled : true;
  const arxivEnabled = draft?.has('watchChannels') ? draft.has('arxivEnabled') : target?.arxivEnabled ?? false;
  const proof = person && !target?.arxivName ? '<div class="settings-fields watch-account-fields watch-paper-fields" data-watch-author data-watch-paper-proof>'
    + '<label>已收录的 arXiv 论文<input name="arxivPaper" maxlength="300" placeholder="arXiv 链接或编号" value="'
    + field('arxivPaper') + '"></label><label>论文署名<input name="arxivName" maxlength="120" placeholder="与论文署名一致" value="'
    + field('arxivName') + '"></label></div>' : '';
  const aliases = target?.arxivAliases.length
    ? '<p class="watch-author-aliases">其他署名 · ' + esc(target.arxivAliases.join(' · ')) + '</p>' : '';
  return '<form method="post" data-settings-save data-watch-form action="' + esc(awaitingSource ? watchCandidatesPath : watchPath)
    + (keyword ? '&amp;q=' + encodeURIComponent(keyword) : '') + '" class="settings-form">'
    + (target ? hidden('id', target.id) + hidden('version', draft?.get('version') ?? target.version) : '')
    + (!target ? '<div class="settings-fields"><label>名称<input name="name" required maxlength="120" value="' + field('name') + '"></label>'
      + '<label>类型<select name="kind">' + Object.entries(kinds).map(([id, label]) =>
        '<option value="' + id + '"' + (draft?.get('kind') === id ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label></div>' : '')
    + accounts
    + '<div class="watch-utilities">' + trackingTagFields('项目标签', target?.categories ?? [], draft, Boolean(target))
    + watchChannels(xEnabled, arxivEnabled, person) + '</div>' + proof + aliases
    + '<label class="watch-note">备注' + trackingNote(note, '为什么关注这个人或团队？') + '</label>'
    + trackingActions(target ? '保存修改' : '添加关注', { enabled: false, saved,
      leading: references ? '<p class="tracking-source">' + references + '</p>' : '' },
      target ? removeButton('移除关注', '确定移除 ' + target.name + '？该对象将从关注名单中移除。') : '') + '</form>';
}

type Repository = Pick<ReturnType<typeof trackedRepositories>[number], 'repository' | 'project' | 'categories'>
  & Partial<ReturnType<typeof trackedRepositories>[number]>;

function repositoryForm(item?: Repository, draft?: URLSearchParams, candidate = false, saved = false, query = '') {
  const collectPrs = draft?.get('trackPullRequests') === '1' || (!draft?.has('trackPullRequests') && item?.trackPullRequests === true);
  const scope = '<div class="repository-scope"><span aria-hidden="true">采集范围</span>'
    + '<div class="repository-scope-options" role="radiogroup" aria-label="采集范围">'
    + '<label><input class="visually-hidden" type="radio" name="trackPullRequests" value="0"' + checked(!collectPrs)
    + '><span>仅 Release</span></label>'
    + '<label><input class="visually-hidden" type="radio" name="trackPullRequests" value="1"' + checked(collectPrs)
    + '><span>Release + PR</span></label></div></div>';
  return '<form method="post" action="/configure?tab=repositories' + (candidate ? '&amp;view=candidates' : '')
    + (query ? '&amp;q=' + encodeURIComponent(query) : '') + '" class="settings-form" data-settings-save>'
    + (item ? hidden('id', item.repository) + hidden('repository', item.repository)
      + (item.version ? hidden('version', draft?.get('version') ?? item.version) : '')
      : '<label>GitHub 或 GitCode 仓库链接<input name="repository" inputmode="url" required maxlength="220" placeholder="https://github.com/vllm-project/vllm" value="'
        + esc(draft?.get('repository') ?? '') + '"></label>')
    + trackingTagFields('类别', item?.categories ?? [], draft, Boolean(item?.version) && !candidate)
    + paperSource(item?.paper) + trackingNote(draft?.get('note') ?? item?.note ?? '', '这个项目做什么？为什么跟踪？')
    + (candidate ? '<div class="settings-save">' + scope + '<div class="settings-actions">'
      + '<button class="secondary" name="action" value="skip" formnovalidate>略过</button>'
      + '<button name="action" value="approve">加入跟踪</button></div></div>'
      : trackingActions(item ? '保存修改' : '添加仓库', { enabled: draft ? draft.has('enabled') : item?.enabled ?? true, saved, leading: scope },
        item ? removeButton('移除仓库', '确定移除 ' + item.repository + '？该仓库将从跟踪列表中移除。') : '')) + '</form>';
}

const repositoryCategoryDomains = new Map([
  ['compiler', 'compiler'], ['inference', 'runtime'], ['kernel', 'hardware'], ['framework', 'models'],
]);

function customCategoryColors(keys: string[]) {
  const colors = new Map<string, number>();
  const used = new Set([15, 168, 43, 278]);
  for (const key of [...new Set(keys)].filter(key => !repositoryCategoryDomains.has(key)).sort()) {
    let hue = parseInt(hash(key.toLowerCase()).slice(0, 8), 16) % 360;
    const gap = used.size < 12 ? 23 : used.size < 24 ? 11 : 1;
    let best = hue;
    let bestDistance = -1;
    for (let count = 0; count < 360; count++, hue = (hue + 137) % 360) {
      const distance = Math.min(...[...used].map(other => Math.min(Math.abs(hue - other), 360 - Math.abs(hue - other))));
      if (distance > bestDistance) { best = hue; bestDistance = distance; }
      if (distance >= gap) break;
    }
    hue = best;
    colors.set(key, hue);
    used.add(hue);
  }
  return colors;
}

function trackingBadges(categories: string[], colors: Map<string, number>) {
  if (!categories.length) return '';
  return '<span class="repository-badges">' + categories.map(category => {
    const domain = repositoryCategoryDomains.get(category);
    const style = domain ? ' data-domain="' + domain + '"' : ' style="--category-hue:' + colors.get(category) + '"';
    return '<span class="category-badge"' + style + ' data-tracking-tag-key="' + esc(category) + '">'
      + esc(trackingCategories.get(category) ?? category) + '</span>';
  }).join('') + '</span>';
}

function repositoryCategoryOptions(items: { categories: string[] }[]) {
  return [...new Set([...trackingCategories.keys(), ...items.flatMap(item => item.categories)])];
}

export function updatedTrackingBadges(db: DatabaseSync, scope: 'watch' | 'repositories', categories: string[]) {
  const keys = scope === 'watch' ? editableWatchTargets(db).flatMap(target => target.categories)
    : repositoryCategoryOptions([...trackedRepositories(db), ...pendingRepositories(db)]);
  return trackingBadges(categories, customCategoryColors(keys));
}

function trackingOrigin(source?: string) {
  if (!source) return '';
  const manual = source === '手动添加';
  const star = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"><path d="M8 1.4 10 5.5l4.5.7-3.3 3.2.8 4.6L8 11.8 4 14l.8-4.6L1.5 6.2 6 5.5z"/></svg>';
  return '<span class="settings-state tracking-origin' + (manual ? ' tracking-origin-manual' : '') + '">'
    + (manual ? star : '') + esc(source) + '</span>';
}

function repositoryRow(item: Repository, form: string, open: boolean, colors: Map<string, number>) {
  const repo = trackedRepository(item.repository);
  return '<details id="repository-' + esc(item.repository) + '" class="settings-row" name="repository-editor"'
    + (open ? ' open' : '') + '><summary>'
    + trackingOrigin(item.source)
    + '<strong>' + esc(item.project) + '</strong>' + trackingBadges(item.categories, colors)
    + '<small class="repository-meta"><a class="repository-link" href="' + esc(repo?.url ?? '')
    + '" target="_blank" rel="noopener noreferrer">' + (repo?.provider === 'github' ? githubIcon : '')
    + '<span>' + esc(repo?.provider === 'gitcode' ? 'GitCode · ' + repo.fullName : item.repository) + '</span></a>'
    + '</small></summary>' + form + '</details>';
}

function topicForm(topic?: PaperTopic, draft?: URLSearchParams, saved = false, direction?: PaperDirection) {
  const field = (name: string, fallback = '') => esc(draft?.get(name) ?? fallback);
  const multiple = direction && direction.rules.length > 1;
  const group = topic && multiple ? '第 ' + (direction.rules.indexOf(topic) + 1) + ' 组' : '';
  const toggle = topic ? '<button type="submit" class="secondary" name="action" value="'
    + (topic.enabled ? 'disable" formnovalidate>停用' : 'enable">启用') + '</button>' : '';
  const note = [group, topic && !topic.enabled ? '已停用' : '', topic?.artifact ? '仅匹配加速器算子论文' : ''].filter(Boolean).join(' · ');
  const anchor = topic && direction && topic.id !== direction.id ? ' id="paper-' + esc(topic.id) + '"' : '';
  return '<form method="post" data-settings-save data-paper-topic action="/configure?tab=papers" class="settings-form"' + anchor + '>'
    + (topic ? hidden('id', topic.id) + hidden('version', draft?.get('version') ?? hash(topic))
      : direction ? hidden('directionId', direction.id)
      : '<label>方向名称<input name="label" required maxlength="36" value="' + field('label') + '"></label>')
    + (note ? '<p class="settings-help">' + esc(note) + '</p>' : '')
    + '<div class="settings-fields"><label>关键词<textarea class="paper-terms" name="terms" required rows="2" placeholder=" ">' + field('terms', topic?.terms.join('\n')) + '</textarea></label>'
    + '<label>语境词（可选）<textarea class="paper-terms" name="requiresAny" rows="2" placeholder=" ">' + field('requiresAny', topic?.requiresAny?.join('\n')) + '</textarea></label></div>'
    + trackingActions(topic ? '保存' : direction ? '添加关键词组' : '添加方向', { enabled: false, saved },
      topic ? toggle + removeButton('删除', multiple ? '确定删除这组关键词？其他组和历史资讯会保留。'
        : '确定删除这个论文方向？历史资讯会保留。') : '') + '</form>';
}

function modelForm(db: DatabaseSync, draft?: URLSearchParams, saved = false) {
  const env = modelEnvironment(db);
  const current = llmBackend(env);
  const provider = draft?.get('provider') ?? current;
  const names = { codex: 'Codex CLI', deepseek: 'DeepSeek', 'openai-compatible': 'OpenAI 兼容服务 / Coding Plan' };
  const profiles = rememberedModelProfiles(db);
  const activeBackend = current === 'codex' ? names.codex : 'Pi + ' + names[current];
  const activeProvider = current === 'openai-compatible' ? '兼容 API' : names[current];
  const activeModel = current === 'codex' ? '' : env.AI_NEWS_LLM_MODEL?.trim() || (current === 'deepseek' ? 'deepseek-flash' : '');
  const active = activeModel ? activeProvider + ' · ' + activeModel : activeProvider;
  const savedUrl = URL.parse(env.AI_NEWS_LLM_BASE_URL ?? '');
  const base = savedUrl && !savedUrl.username && !savedUrl.password && !savedUrl.search && !savedUrl.hash ? env.AI_NEWS_LLM_BASE_URL : '';
  const field = (key: string, fallback = '') => esc(draft?.get(key) ?? fallback);
  const mode = draft?.get('jsonMode') ?? env.AI_NEWS_LLM_JSON_MODE;
  return '<div class="settings-section-head model-heading"><h2>模型后端</h2>'
    + '<span class="kind-badge model-summary" title="' + esc(activeBackend) + '">' + esc(active) + '</span></div>'
    + '<form method="post" data-settings-save action="/configure?tab=model" class="settings-form settings-list model-form" data-model-settings>'
    + '<template data-model-profiles="' + esc(JSON.stringify(profiles)) + '"></template>'
    + '<label>供应商<select name="provider">' + modelProviders.map(id => '<option value="' + id + '"'
      + (id === provider ? ' selected' : '') + '>' + names[id] + '</option>').join('') + '</select></label>'
    + '<div class="settings-fields" data-model-api><label>模型 ID<input name="model" maxlength="200" value="'
    + field('model', current === 'codex' ? '' : env.AI_NEWS_LLM_MODEL) + '"></label>'
    + '<label>JSON 输出<select name="jsonMode"><option value="object">JSON 对象</option><option value="prompt"'
    + (mode === 'prompt' ? ' selected' : '') + '>由提示词约束</option></select></label></div>'
    + '<label data-model-base>套餐 Base URL<input name="baseUrl" type="url" maxlength="500" placeholder="https://api.example.com/coding/v1" value="'
    + field('baseUrl', current === 'openai-compatible' ? base : '') + '"></label>'
    + '<div class="model-key-field" data-model-api><div class="model-key-heading">'
    + '<label for="model-api-key">API 密钥</label><span class="model-key-status" data-model-key-status hidden>已保存</span></div>'
    + '<input id="model-api-key" name="apiKey" type="password" maxlength="4096" autocomplete="new-password"></div>'
    + '<div class="settings-save"><span class="repository-save-status" role="status" data-model-status data-settings-status>'
    + (saved ? '已保存' : '') + '</span>'
    + '<div class="settings-actions"><button type="submit" class="secondary" name="action" value="test" data-model-test>测试连接</button>'
    + '<button type="submit" name="action" value="save">保存设置</button></div></div></form>';
}

export function settingsPage(db: DatabaseSync, tabs: URLSearchParams, draft?: URLSearchParams, error?: string,
  analysis?: Awaited<ReturnType<typeof analyzeSetup>>, setupJob?: { id: string }, setupDraftId?: string) {
  const papers = tabs.get('tab') === 'papers';
  const model = tabs.get('tab') === 'model';
  const repositories = tabs.get('tab') === 'repositories';
  const setup = tabs.get('tab') === 'setup';
  const awards = tabs.get('tab') === 'awards';
  const watch = !papers && !model && !repositories && !setup && !awards;
  const candidates = watch && tabs.get('view') === 'candidates';
  const targets = watch ? editableWatchTargets(db) : [];
  const tracked = watch || repositories ? trackedRepositories(db) : [];
  const pending = repositories ? pendingRepositories(db) : [];
  const options = repositoryCategoryOptions([...tracked, ...pending]);
  const colors = customCategoryColors(watch ? targets.flatMap(item => item.categories) : options);
  const navigation = '<nav class="settings-tabs" aria-label="设置类别">' + [
    { tab: 'watch', label: '关注名单', active: watch, icon: '<circle cx="9" cy="7" r="3"/><path d="M3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m1-16a3 3 0 0 1 0 6m2 4a4 4 0 0 1 3 4v2"/>' },
    { tab: 'repositories', label: '跟踪仓库', active: repositories, icon: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="6" r="2"/><path d="M6 7v10m12-9a8 8 0 0 1-8 8H6"/>' },
    { tab: 'papers', label: '论文方向', active: papers, icon: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>' },
    { tab: 'awards', label: '论文奖项', active: awards, icon: '<circle cx="12" cy="9" r="6"/><path d="M8 14l-2 8 6-3 6 3-2-8"/>' },
    { tab: 'setup', label: setupPageTitle, active: setup, icon: '<path d="M3 7V5h7l2 3h9v12H3V7m6 7h6m-3-3v6"/>' },
    { tab: 'model', label: '模型后端', active: model, icon: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/>' },
  ].map(({ tab, label, active, icon }) => '<a href="/configure?tab=' + tab + '"' + (active ? ' aria-current="page"' : '') + '>'
    + '<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"'
    + ' stroke-linejoin="round" aria-hidden="true" focusable="false">' + icon + '</svg><span>' + esc(label) + '</span></a>').join('') + '</nav>';
  const notice = error ? '<p class="status" role="alert">' + esc(error) + '</p>'
    : papers && tabs.has('saved') && tabs.has('replay') ? '<p class="status" role="status">'
      + (tabs.has('verified') ? '关键词已通过验证并保存。' : '已收窄匹配条件并保存。')
      + keywordReplayText(tabs.get('replay')) + (tabs.has('incomplete') ? '部分历史检索未完成。' : '') + '</p>'
    : setup && tabs.has('saved') ? '<p class="status" role="status">'
      + (tabs.has('skippedRules') ? '已跳过 ' + esc(tabs.get('skippedRules')) + ' 组停用或删除的关键词。请到论文方向重新验证后启用。'
        : tabs.has('pendingAccounts') ? '' : '已应用勾选项，下次采集生效。')
      + (tabs.has('pendingAccounts') ? esc(tabs.get('pendingAccounts')) + ' 个 X 账号已加入<a href="/configure?tab=watch&amp;view=candidates">待审核</a>，确认归属后才会采集。' : '') + '</p>'
    : model && tabs.has('tested') ? '<p role="status">连接成功，模型已返回 JSON。</p>'
    : tabs.has('removed') ? '<p role="status">' + (papers ? tabs.has('direction') ? '已删除这组关键词。' : '已删除方向，下次采集生效。' : '已移除，下次采集生效。') + '</p>'
    : tabs.get('reviewed') === 'approve' ? '<p role="status">已加入关注，下次采集生效。</p>'
    : tabs.get('reviewed') === 'skip' ? '<p role="status">已略过候选。</p>' : '';
  const group = papers ? 'paper-editor' : repositories ? 'repository-editor' : 'watch-editor';
  const row = (title: string, description: string, form: string, open: boolean, id: string, target?: WatchTarget) =>
    '<details class="settings-row" id="' + esc(id) + '" name="' + group + '"' + (open ? ' open' : '') + '><summary>'
    + trackingOrigin(target?.source)
    + '<strong>' + esc(title) + '</strong>' + (target ? trackingBadges(target.categories, colors) : '')
    + (description ? '<small>' + esc(description) + '</small>' : '') + '</summary>' + form + '</details>';
  const forId = (id: string) => draft?.get('id') === id ? draft : undefined;
  const newDraft = draft && !draft.has('id') ? draft : undefined;
  let content: string;
  if (awards) {
    const status = awardStatus(root);
    const result = tabs.get('result');
    const message = result === 'updated' ? '奖项库已更新。' : result === 'current' ? '已是最新版本。' : result === 'saved' ? '设置已保存。' : '';
    content = '<div class="settings-section-head"><h2>论文奖项</h2></div>'
      + '<div class="settings-list settings-form"><strong>公共奖项库 · ' + status.count + ' 条</strong>'
      + '<p class="settings-help">版本 ' + esc(status.version) + ' · '
      + (status.checked ? '上次成功检查 ' + esc(new Date(status.checked).toLocaleString('zh-CN')) : '尚未检查更新') + '</p>'
      + '<p class="settings-help">其中 ' + status.pending + ' 条尚未核实全部作者身份。更新同时同步重点机构高亮规则，保留本地补充。</p>'
      + (message && !error ? '<p role="status">' + message + '</p>' : '')
      + '<form method="post" action="/configure?tab=awards"><button name="action" value="update">更新奖项库</button></form>'
      + '<form method="post" action="/configure?tab=awards" class="settings-actions">'
      + '<label><input type="checkbox" name="auto"' + (status.auto ? ' checked' : '') + '> 每月首次启动时自动检查更新</label>'
      + '<button class="secondary" name="action" value="auto">保存</button></form></div>';
  } else if (setup) {
    const snapshot = setupSnapshot(db);
    content = collectionSetupForm(snapshot, setupSelection(snapshot, draft), analysis, setupJob, setupDraftId,
      analysis && setupComparison(db, analysis, setupDraftId));
  } else if (model) {
    content = modelForm(db, draft, !error && tabs.has('saved'));
  } else if (repositories) {
    const reviewing = tabs.get('view') === 'candidates';
    const query = tabs.get('q')?.trim().slice(0, 120) ?? '';
    const matches = (...values: string[]) => values.some(value => value.toLowerCase().includes(query.toLowerCase()));
    const categoriesForSearch = (item: Repository) => item.categories.map(key => trackingCategories.get(key) ?? key);
    const selected = draft?.get('id') ?? tabs.get('repository');
    const items = tracked.filter(item => item.repository === selected || matches(item.project, item.repository, item.note, ...categoriesForSearch(item)))
      .sort((a, b) => a.project.localeCompare(b.project) || a.repository.localeCompare(b.repository));
    const suffix = query ? '&amp;q=' + encodeURIComponent(query) : '';
    content = '<div class="settings-section-head"><h2>跟踪仓库</h2><nav class="settings-switch" aria-label="仓库视图">'
      + '<a href="/configure?tab=repositories' + suffix + '"' + (reviewing ? '' : ' aria-current="page"') + '>已跟踪</a>'
      + '<a href="/configure?tab=repositories&amp;view=candidates' + suffix + '"' + (reviewing ? ' aria-current="page"' : '') + '>待审核'
      + (pending.length ? '<span>' + pending.length + '</span>' : '') + '</a></nav></div>'
      + '<div class="settings-tools"><form method="get" action="/configure" class="settings-search" role="search">' + hidden('tab', 'repositories')
      + (reviewing ? hidden('view', 'candidates') : '') + '<input type="search" name="q" aria-label="查找仓库" maxlength="120" placeholder="查找项目或仓库" value="'
      + esc(query) + '"><button type="submit" class="secondary">查找</button></form>'
      + (reviewing ? '' : createAction('添加仓库', repositoryForm(undefined, newDraft, false, false, query), Boolean(newDraft), group)) + '</div>'
      + trackingTagTemplates(options, colors);
    if (reviewing) {
      const queue = pending.filter(item => matches(item.project, item.repository, item.paperTitle, ...categoriesForSearch(item)));
      content += queue.length ? '<div class="settings-list">' + queue.map(item =>
        repositoryRow({ ...item, source: '来源于论文' }, repositoryForm(
          { ...item, paper: { id: item.paperId, title: item.paperTitle } }, forId(item.repository), true),
        item.repository === selected, colors)).join('') + '</div>'
        : '<p class="settings-empty">没有匹配的待审核仓库。</p>';
    } else {
      content += items.length ? '<div class="settings-list">' + items.map(item =>
        repositoryRow(item, repositoryForm(item, forId(item.repository), false,
          !error && tabs.has('saved') && item.repository === selected, query), item.repository === selected, colors)).join('') + '</div>'
        : '<p class="settings-empty">没有匹配的仓库。</p>';
    }
  } else if (papers) {
    const directions = paperDirections(db);
    const addition = newDraft?.get('directionId');
    const adding = !addition && (Boolean(newDraft) || tabs.has('new'));
    const selectedId = adding ? null : addition ?? draft?.get('id') ?? tabs.get('direction');
    const suggestions = paperMergeSuggestions(directions);
    content = '<div class="settings-section-head"><h2>论文方向</h2></div>'
      + '<div class="settings-tools"><p class="settings-help">每行一个英文词或短语。任一组命中即可。若填写语境词，须在同一标题或摘要句中同时命中本组的任一关键词和任一语境词。</p>'
      + createAction('添加论文方向', topicForm(undefined, adding ? newDraft : undefined), adding, group) + '</div>';
    if (suggestions.length) content += '<p class="settings-help">可考虑将' + suggestions.map(({ source, target }) =>
      '「' + esc(source.label) + '」与「' + esc(target.label) + '」').join('、') + '合并。现有规则仍各自生效。</p>';
    content += directions.length ? '<div class="settings-list">' + directions.map(direction => {
      const { rules, id, label } = direction;
      const active = rules.filter(rule => rule.enabled);
      const summary = [rules.length > 1 ? active.length + ' / ' + rules.length + ' 组启用' : !active.length ? '已停用' : '',
        ...(active.length ? active : rules).flatMap(rule => rule.terms).slice(0, 4)].filter(Boolean).join(' · ');
      const forms = rules.map(rule => topicForm(rule, forId(rule.id), !error && tabs.has('saved') && rule.id === selectedId, direction));
      const add = '<details class="paper-add-rule"' + (addition === id ? ' open' : '') + '><summary>添加关键词组</summary>'
        + topicForm(undefined, addition === id ? newDraft : undefined, false, direction) + '</details>';
      return row(label, summary, forms.join('') + add, id === selectedId || rules.some(rule => rule.id === selectedId), 'paper-' + id);
    }).join('') + '</div>' : '<p class="settings-empty">暂无论文方向。</p>';
  } else {
    const proposals = listWatchProposals(db);
    const pendingCount = proposals.length + targets.filter(target => !watchTargetConfigured(target)).length;
    const projectNames = [...new Set([...watchProjectPresets, ...tracked.map(item => item.project),
      ...targets.flatMap(item => item.categories.filter(category => !trackingCategories.has(category)))])];
    const projectColors = customCategoryColors(projectNames);
    const keyword = tabs.get('q')?.trim().slice(0, 120) ?? '';
    const suffix = keyword ? '&q=' + encodeURIComponent(keyword) : '';
    const matches = (values: string[]) => values.some(value => value.toLowerCase().includes(keyword.toLowerCase().replace(/^@/, '')));
    const switcher = '<nav class="settings-switch" aria-label="关注名单视图">'
      + '<a data-watch-view="following" href="' + esc(watchPath + suffix) + '"' + (candidates ? '' : ' aria-current="page"') + '>已关注</a>'
      + '<a data-watch-view="candidates" href="' + esc(watchCandidatesPath + suffix) + '"' + (candidates ? ' aria-current="page"' : '') + '>待审核'
      + (pendingCount ? '<span>' + pendingCount + '</span>' : '') + '</a></nav>';
    const selected = draft?.get('id') ?? tabs.get('target');
    const visibleTargets = targets.filter(target => target.id === selected || matches([
      target.name, target.arxivName ?? '', ...target.arxivAliases, target.organization, target.note, target.source,
      ...target.categories.map(key => trackingCategories.get(key) ?? key),
      ...target.identities.map(identity => identity.value),
    ]));
    const queue = proposals.filter(candidate => matches([candidate.name, candidate.paperName ?? '', candidate.pendingX?.handle ?? '',
      ...candidate.identities.map(([, value]) => value)]));
    const watchRows = (items: WatchTarget[], awaitingSource = false) => items.map(target => {
      const activeX = hasWatchAccount(target) && target.trackingEnabled;
      const status = awaitingSource ? '待启用采集' : activeX || target.arxivEnabled ? '' : '已暂停';
      const identifier = target.orcid ? 'ORCID ' + target.orcid : target.openAlexId ? 'OpenAlex ' + target.openAlexId : '';
      const description = [status, target.organization ? '组织 · ' + target.organization : '',
        identifier].filter(Boolean).join(' · ');
      const form = watchForm(target, forId(target.id), keyword, !error && tabs.has('saved') && target.id === selected, awaitingSource);
      return row(target.arxivName ?? target.name, description, form, target.id === selected, 'watch-' + target.id, target);
    }).join('');
    const followingRows = watchRows(visibleTargets.filter(watchTargetConfigured));
    const reviewRows = candidateRows(queue, keyword) + watchRows(visibleTargets.filter(target => !watchTargetConfigured(target)), true);
    content = '<div class="settings-section-head"><h2>关注对象</h2>' + switcher + '</div>';
    content += '<div class="settings-tools"><form method="get" action="/configure" class="settings-search" role="search">' + hidden('tab', 'watch')
      + '<input type="hidden" name="view" value="candidates"' + (candidates ? '' : ' disabled') + '>'
      + '<input type="search" name="q" aria-label="查找关注对象" maxlength="120" value="' + esc(keyword) + '" placeholder="查找名称或账号">'
      + '<button type="submit" class="secondary">查找</button>' + (keyword ? '<a data-watch-clear href="'
        + esc(candidates ? watchCandidatesPath : watchPath) + '">清除搜索</a>' : '') + '</form>'
      + createAction('添加关注对象', watchForm(undefined, newDraft, keyword), Boolean(newDraft), group) + '</div>'
      + trackingTagTemplates(projectNames, projectColors)
      + '<div data-watch-panel="following"' + (candidates ? ' hidden' : '') + '>'
      + (followingRows ? '<div class="settings-list">' + followingRows + '</div>'
        : '<p class="settings-empty">没有匹配的关注对象。</p>') + '</div>'
      + '<div data-watch-panel="candidates"' + (candidates ? '' : ' hidden') + '>' + (reviewRows ? '<div class="settings-list">' + reviewRows + '</div>'
        : '<p class="settings-empty">' + (keyword ? '没有匹配的待审核对象。' : '暂无待审核候选。') + '</p>') + '</div>';
  }
  return page('采集设置', '<div class="listing-layout settings-layout"><aside class="settings-sidebar">' + navigation + '</aside><section class="listing-column"'
    + (watch ? ' data-watch-settings' : '') + ' aria-label="' + (awards ? '论文奖项' : setup ? setupPageTitle : model ? '模型后端' : papers ? '论文方向' : repositories ? '跟踪仓库' : '关注名单') + '">'
    + notice + content + '</section></div>', { activeList: 'configure' });
}
