import type { DatabaseSync } from 'node:sqlite';
import { loadPaperInterests } from '../app/paper-interests.js';
import { editableWatchTargets } from '../app/watch-settings.js';
import { listWatchProposals, watchNamespaces } from '../app/watch-proposals.js';
import { hash } from '../core/json.js';
import { repositoryCategories, trackedRepositories } from '../app/repository-tracking.js';
import { esc, page } from './views.js';

const names = { x: 'X 用户名', 'github-user': 'GitHub 用户名', 'github-repo': 'GitHub 仓库', 'arxiv-author': 'arXiv 作者名' };
const examples = { x: '@username', 'arxiv-author': 'Given Name Family Name' };
const kinds: Record<string, string> = { person: '作者', project: '项目', organization: '组织', team: '团队' };
type WatchTarget = ReturnType<typeof editableWatchTargets>[number];
type PaperTopic = ReturnType<typeof loadPaperInterests>['topics'][number];

const hidden = (name: string, value: string) => '<input type="hidden" name="' + name + '" value="' + esc(value) + '">';
const checked = (value: boolean) => value ? ' checked' : '';
const watchPath = '/configure?tab=watch';
export const watchCandidatesPath = watchPath + '&view=candidates';

function candidateList(proposals: ReturnType<typeof listWatchProposals>) {
  return '<div class="settings-list">' + proposals.map(candidate => '<article class="settings-candidate">'
    + '<h3>' + esc(candidate.name) + '</h3><p>' + esc(candidate.reason) + '</p>'
    + '<ul class="candidate-identities">' + candidate.identities.map(([namespace, value]) =>
      '<li>' + esc(names[namespace] + ' · ' + value) + '</li>').join('') + '</ul>'
    + '<div class="settings-candidate-actions"><a href="' + esc(candidate.url) + '" target="_blank" rel="noopener noreferrer">查看依据</a>'
    + '<form method="post" action="/watchlist">' + hidden('id', candidate.id)
    + '<button class="secondary" name="action" value="skip">略过</button>'
    + '<button name="action" value="approve">加入关注</button></form></div></article>').join('') + '</div>';
}

function createAction(label: string, form: string, open: boolean, group: string) {
  return '<details class="settings-create" name="' + group + '"' + (open ? ' open' : '') + '><summary>' + esc(label) + '</summary>' + form + '</details>';
}

function watchForm(target?: WatchTarget, draft?: URLSearchParams, keyword = '') {
  const field = (name: string, fallback = '') => esc(draft?.get(name) ?? fallback);
  return '<form method="post" action="/configure?tab=watch' + (keyword ? '&amp;q=' + encodeURIComponent(keyword) : '') + '" class="settings-form">'
    + (target ? hidden('id', target.id) + hidden('version', draft?.get('version') ?? target.version) : '')
    + '<div class="settings-fields"><label>名称<input name="name" required maxlength="120" value="' + field('name', target?.name) + '"></label>'
    + (!target ? '<label>类型<select name="kind">' + Object.entries(kinds).map(([id, label]) =>
      '<option value="' + id + '"' + (draft?.get('kind') === id ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>' : '')
    + '</div><div class="settings-fields">' + watchNamespaces.map(namespace =>
      '<label>' + names[namespace] + '<textarea class="watch-identity" name="' + namespace + '" rows="1" placeholder="' + examples[namespace] + '">'
        + field(namespace, target?.identities.filter(item => item.namespace === namespace).map(item => item.value).join('\n')) + '</textarea></label>').join('')
    + '</div><div class="settings-save"><label class="filter-checkbox"><input type="checkbox" name="enabled"'
    + checked(draft ? draft.has('enabled') : target?.trackingEnabled ?? true) + '>参与采集</label>'
    + '<span class="settings-help">多个标识每行填写一个。</span><button type="submit">' + (target ? '保存关注对象' : '添加关注') + '</button></div></form>';
}

type Repository = ReturnType<typeof trackedRepositories>[number];

function repositoryForm(item?: Repository, draft?: URLSearchParams) {
  const category = draft?.get('category') ?? item?.category ?? 'inference';
  const project = draft?.get('project') ?? item?.project ?? '';
  const repository = draft?.get('repository') ?? item?.repository ?? '';
  return '<form method="post" action="/configure?tab=repositories" class="settings-form">'
    + (item ? hidden('id', item.repository) + hidden('version', draft?.get('version') ?? item.version) : '')
    + '<div class="settings-fields"><label>类别<select name="category">'
    + [...repositoryCategories].map(([key, label]) => '<option value="' + key + '"'
      + (key === category ? ' selected' : '') + '>' + esc(label) + '</option>').join('')
    + '</select></label><label>项目<input name="project" required maxlength="100" placeholder="vLLM" value="' + esc(project) + '"></label>'
    + '<label>GitHub 仓库<input name="repository" required maxlength="220" placeholder="vllm-project/vllm" value="'
    + esc(repository) + '"' + (item ? ' readonly' : '') + '></label></div>'
    + '<div class="settings-save"><label class="filter-checkbox"><input type="checkbox" name="enabled"'
    + checked(draft ? draft.has('enabled') : item?.enabled ?? true) + '>参与采集</label>'
    + '<button type="submit">' + (item ? '保存仓库' : '添加仓库') + '</button></div></form>';
}

function topicForm(topic?: PaperTopic, isDefault = false, draft?: URLSearchParams) {
  const field = (name: string, fallback = '') => esc(draft?.get(name) ?? fallback);
  return '<form method="post" action="/configure?tab=papers" class="settings-form">'
    + (topic ? hidden('id', topic.id) + hidden('version', draft?.get('version') ?? hash(topic))
      : '<label>方向名称<input name="label" required maxlength="36" value="' + field('label') + '"></label>')
    + '<div class="settings-fields"><label>关键词<textarea class="paper-terms" name="terms" required rows="2">' + field('terms', topic?.terms.join('\n')) + '</textarea></label>'
    + '<label>语境词（可选）<textarea class="paper-terms" name="requiresAny" rows="2">' + field('requiresAny', topic?.requiresAny?.join('\n')) + '</textarea></label></div>'
    + '<div class="settings-save"><label class="filter-checkbox"><input type="checkbox" name="enabled"'
    + checked(draft ? draft.has('enabled') : topic?.enabled ?? true) + '>启用方向</label>'
    + '<label class="filter-checkbox"><input type="checkbox" name="discover"'
    + checked(draft ? draft.has('discover') : topic?.discover !== false) + '>主动搜索 arXiv</label>'
    + (isDefault ? '<button class="secondary" name="action" value="reset" formnovalidate>恢复项目默认</button>' : '')
    + '<button type="submit">' + (topic ? '保存关键词' : '添加方向') + '</button></div></form>';
}

export function settingsPage(db: DatabaseSync, tabs: URLSearchParams, draft?: URLSearchParams, error?: string) {
  const papers = tabs.get('tab') === 'papers';
  const repositories = tabs.get('tab') === 'repositories';
  const watch = !papers && !repositories;
  const candidates = watch && tabs.get('view') === 'candidates';
  const navigation = '<nav class="settings-tabs" aria-label="设置类别">'
    + '<a href="/configure?tab=watch"' + (watch ? ' aria-current="page"' : '') + '>关注名单</a>'
    + '<a href="/configure?tab=repositories"' + (repositories ? ' aria-current="page"' : '') + '>跟踪仓库</a>'
    + '<a href="/configure?tab=papers"' + (papers ? ' aria-current="page"' : '') + '>论文关键词</a></nav>';
  const notice = error ? '<p class="status" role="alert">' + esc(error) + '</p>'
    : tabs.has('saved') ? '<p role="status">已保存，下次采集使用新配置。</p>'
    : tabs.get('reviewed') === 'approve' ? '<p role="status">已加入关注，下次采集生效。</p>'
    : tabs.get('reviewed') === 'skip' ? '<p role="status">已略过候选。</p>' : '';
  const group = papers ? 'paper-editor' : repositories ? 'repository-editor' : 'watch-editor';
  const row = (title: string, description: string, state: string, form: string, open: boolean) =>
    '<details class="settings-row" name="' + group + '"' + (open ? ' open' : '') + '><summary>'
    + (state ? '<span class="settings-state muted">' + esc(state) + '</span>' : '') + '<strong>' + esc(title) + '</strong>'
    + (description ? '<small>' + esc(description) + '</small>' : '') + '</summary>' + form + '</details>';
  const forId = (id: string) => draft?.get('id') === id ? draft : undefined;
  const newDraft = draft && !draft.has('id') ? draft : undefined;
  let content: string;
  if (repositories) {
    const items = trackedRepositories(db).sort((a, b) => a.project.localeCompare(b.project) || a.repository.localeCompare(b.repository));
    const selected = draft?.get('id') ?? tabs.get('repository');
    content = '<div class="settings-section-head"><h2>跟踪仓库</h2>'
      + createAction('添加仓库', repositoryForm(undefined, newDraft), Boolean(newDraft), group) + '</div>'
      + [...repositoryCategories].map(([key, label]) => {
        const projects = new Map<string, Repository[]>();
        for (const item of items.filter(item => item.category === key)) {
          const group = projects.get(item.project) ?? [];
          group.push(item);
          projects.set(item.project, group);
        }
        if (!projects.size) return '';
        return '<section><h3>' + esc(label) + '</h3>'
          + [...projects].map(([project, repos]) => '<h4>' + esc(project) + '</h4><div class="settings-list">'
            + repos.map(item => row(item.repository, '', item.enabled ? '采集中' : '已暂停',
              repositoryForm(item, forId(item.repository)), item.repository === selected)).join('') + '</div>').join('')
          + '</section>';
      }).join('');
  } else if (papers) {
    const interests = loadPaperInterests(db);
    const defaults = new Set(loadPaperInterests().topics.map(topic => topic.id));
    const labels = new Map(db.prepare('SELECT id, label FROM topic').all().map(topic => [String(topic.id), String(topic.label)]));
    const adding = Boolean(newDraft) || tabs.has('new');
    const selectedId = adding ? null : draft?.get('id') ?? tabs.get('direction');
    content = '<div class="settings-section-head"><h2>论文方向</h2></div>'
      + '<div class="settings-tools"><p class="settings-help">每行填写一个英文词或短语。设置语境词后，标题或贡献句需同时命中关键词和语境词。</p>'
      + createAction('添加论文方向', topicForm(undefined, false, newDraft), adding, group) + '</div>'
      + '<div class="settings-list">' + interests.topics.map(topic =>
        row(labels.get(topic.id) ?? topic.id, topic.terms.slice(0, 4).join(' · '),
          !topic.enabled ? '已停用' : topic.discover === false ? '仅本地匹配' : '主动搜索',
          topicForm(topic, defaults.has(topic.id), forId(topic.id)), topic.id === selectedId)).join('') + '</div>';
  } else {
    const proposals = listWatchProposals(db);
    const keyword = tabs.get('q')?.trim().slice(0, 120) ?? '';
    const suffix = keyword ? '&q=' + encodeURIComponent(keyword) : '';
    const matches = (values: string[]) => values.some(value => value.toLowerCase().includes(keyword.toLowerCase().replace(/^@/, '')));
    const switcher = '<nav class="settings-switch" aria-label="关注名单视图">'
      + '<a data-watch-view="following" href="' + esc(watchPath + suffix) + '"' + (candidates ? '' : ' aria-current="page"') + '>已关注</a>'
      + '<a data-watch-view="candidates" href="' + esc(watchCandidatesPath + suffix) + '"' + (candidates ? ' aria-current="page"' : '') + '>待审核'
      + (proposals.length ? '<span>' + proposals.length + '</span>' : '') + '</a></nav>';
    const targets = editableWatchTargets(db).filter(target => forId(target.id) || matches([target.name, ...target.identities.map(identity => identity.value)]));
    const queue = proposals.filter(candidate => matches([candidate.name, ...candidate.identities.map(([, value]) => value)]));
    content = '<div class="settings-section-head"><h2>关注对象</h2>' + switcher + '</div>';
    content += '<div class="settings-tools"><form method="get" action="/configure" class="settings-search" role="search">' + hidden('tab', 'watch')
      + '<input type="hidden" name="view" value="candidates"' + (candidates ? '' : ' disabled') + '>'
      + '<input type="search" name="q" aria-label="查找关注对象" maxlength="120" value="' + esc(keyword) + '" placeholder="查找名称或账号">'
      + '<button type="submit" class="secondary">查找</button>' + (keyword ? '<a data-watch-clear href="'
        + esc(candidates ? watchCandidatesPath : watchPath) + '">清除搜索</a>' : '') + '</form>'
      + createAction('添加关注对象', watchForm(undefined, newDraft, keyword), Boolean(newDraft), group) + '</div>'
      + '<div data-watch-panel="following"' + (candidates ? ' hidden' : '') + '>'
      + (targets.length ? '<div class="settings-list">' + targets.map(target => row(target.name, [kinds[target.kind], ...target.identities.map(item => item.value)].join(' · '),
        target.trackingEnabled ? '采集中' : '已暂停', watchForm(target, forId(target.id), keyword), Boolean(forId(target.id)))).join('') + '</div>'
        : '<p class="settings-empty">没有匹配的关注对象。</p>') + '</div>'
      + '<div data-watch-panel="candidates"' + (candidates ? '' : ' hidden') + '>' + (queue.length ? candidateList(queue)
        : '<p class="settings-empty">' + (keyword ? '没有匹配的待审核对象。' : '暂无待审核候选。') + '</p>') + '</div>';
  }
  return page('采集设置', '<div class="listing-layout settings-layout"><aside class="settings-sidebar">' + navigation + '</aside><section class="listing-column"'
    + (watch ? ' data-watch-settings' : '') + ' aria-label="' + (papers ? '论文关键词' : repositories ? '跟踪仓库' : '关注名单') + '">'
    + notice + content + '</section></div>', { activeList: 'configure' });
}
