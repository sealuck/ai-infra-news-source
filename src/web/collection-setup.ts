import { arxivCategoryNames } from '../app/arxiv-categories.js';
import { maxSetupReferenceChars, setupKeywordChoice, setupPageTitle, setupPaperRepositories, type analyzeSetup, type setupSnapshot, type setupSelection } from '../app/collection-setup.js';
import { setupPaperUrl } from '../collectors/arxiv-setup.js';
import { folded } from '../core/search.js';
import { esc } from './views.js';

type Snapshot = ReturnType<typeof setupSnapshot>;
type Selection = ReturnType<typeof setupSelection>;
type Analysis = Awaited<ReturnType<typeof analyzeSetup>>;

function option(name: string, value: string, title: string, description = '', checked = true, key?: string, keywords: string[] = []) {
  return '<label class="filter-checkbox setup-option"><input type="checkbox" name="' + name + '" value="' + esc(value) + '"'
    + (keywords.length ? ' data-setup-keywords="' + esc(JSON.stringify(keywords)) + '"' : '')
    + (key ? ' data-setup-choice="' + esc(key) + '"' : '') + (checked ? ' checked' : '') + '><span>' + esc(title)
    + (description ? '<small>' + esc(description) + '</small>' : '') + '</span></label>';
}

const evidenceLink = (url: string, title: string) => '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(title) + '</a>';

function group(title: string, content: string[], note = '') {
  return '<details class="settings-row setup-section" open><summary><strong>' + title + '</strong></summary>'
    + '<div class="settings-form"><div class="setup-options">' + content.join('') + '</div>' + note + '</div></details>';
}

function keywordPair(terms: string[], context: string[] = []) {
  return '关键词 ' + terms.join('、') + ' · 语境词 ' + (context.join('、') || '无');
}

function keywordGroups(analysis: Analysis) {
  const groups = new Map<string, string[]>();
  for (const item of analysis.keywords) {
    const direction = item.term;
    const choices = groups.get(direction) ?? [];
    choices.push(option('keyword', setupKeywordChoice(item),
      keywordPair(item.rule?.terms ?? [item.term], item.rule?.requiresAny),
      [item.independent + ' 篇独立论文支持', item.rule?.artifact ? '仅匹配加速器算子论文' : '',
        item.fromInterest ? item.fromInput ? '兴趣词' : '兴趣术语' : '',
        item.authorProvided ? '论文作者关键词' : item.samples ? '从参考论文提取' : '',
        item.archiveIncomplete ? '不限日期检索未完成' : ''].filter(Boolean).join(' · ')));
    groups.set(direction, choices);
  }
  return [...groups].map(([direction, choices]) => '<fieldset class="setup-keyword-group">'
    + '<legend>' + esc(direction) + '</legend><div class="setup-keyword-choices">' + choices.join('') + '</div></fieldset>');
}

function report(analysis: Analysis) {
  const sample = analysis.historical;
  const date = analysis.month.from + ' 至 ' + analysis.month.through;
  const sampleSummary = sample ? sample.mode === 'submission'
    ? 'arXiv 上月索引返回 ' + sample.total + ' 篇候选，读取 ' + sample.papers.length + ' 篇。'
    : sample.mode === 'local' ? '复用了 ' + sample.papers.length + ' 篇本地近月论文。'
      : '读取 ' + sample.papers.length + ' 篇 arXiv 上月目录论文。'
    : '本次没有取得上月样本。';
  const rss = analysis.currentFeed
    ? '当前 RSS 共 ' + analysis.currentFeed.itemCount + ' 条，公告日期为 ' + analysis.currentFeed.announced.slice(0, 10) + '。'
    : '';
  const saved = analysis.rssDates.length ? '已使用 ' + analysis.rssDates.length + ' 批近月 RSS 快照。' : '本地没有近月 RSS 快照。';
  const incompleteByStep = [
    ['github', 'GitHub 项目检索'], ['openAlex', 'OpenAlex 关联论文检索'],
    ['relevance', '候选信源相关性核验'], ['social', '项目成员的社媒账号核验'],
  ] as const;
  const incomplete = incompleteByStep.flatMap(([step, label]) => {
    const clues = analysis.discoveryCoverage.filter(clue => clue.incomplete?.[step]);
    const directions = [...new Set(clues.map(clue => clue.keyword ?? clue.title))];
    return directions.length ? [label + '未完成 · ' + directions.join('、')] : [];
  });
  if (analysis.discoveryCoverage.some(clue => clue.partial && !clue.incomplete)) {
    incomplete.push('这份旧结果有信源检索未完成，具体环节未记录。');
  }
  const paperSearchGaps = new Map<string, Set<string>>();
  const failureLabels = { 'rate-limit': '接口限流', timeout: '请求超时', network: '连接或服务异常', response: '搜索结果无法读取',
    cancelled: '超出本轮等待时间' };
  for (const item of analysis.archiveCoverage.filter(item => item.remoteFailed)) {
    const reason = item.remoteFailure ? failureLabels[item.remoteFailure] : '原因未记录';
    const terms = paperSearchGaps.get(reason) ?? new Set<string>();
    terms.add(item.terms?.length ? [...item.terms, ...item.requiresAny ?? []].join(' + ') : item.term);
    paperSearchGaps.set(reason, terms);
  }
  for (const [reason, terms] of paperSearchGaps) incomplete.push('arXiv 补查未完成（' + reason + '） · ' + [...terms].join('、'));
  return '<details class="settings-row setup-evidence"><summary><strong>关键词验证</strong></summary>'
    + '<div class="settings-form"><p class="settings-help">查看每组关键词和语境词的筛选结果，以及命中的论文样本。</p>'
    + '<p class="settings-help">' + esc(date) + ' · '
    + esc(saved + rss + sampleSummary) + '</p>'
    + '<p class="settings-help">本次历史补查发起 ' + analysis.archiveRequests + ' 组 arXiv 查询'
    + (analysis.indexedCount ? '，OpenAlex 补充 ' + analysis.indexedCount + ' 篇' : '') + '。各方向按本地相关度排序后送审。</p>'
    + analysis.archiveCoverage.filter(item => item.recalled || item.shortlisted || item.verified).map(item => '<p class="settings-help">' + esc(item.terms?.length
      ? keywordPair(item.terms, item.requiresAny)
        + (item.acceleratorKernel ? ' · 仅匹配加速器算子论文' : '') + ' · 研究方向 ' + item.direction
      : item.term)
      + ' · 粗筛 ' + item.recalled + ' 篇 · 精筛 ' + item.shortlisted + ' 篇 · 通过 ' + item.verified + ' 篇'
      + (item.pending ? ' · 待复核 ' + item.pending + ' 篇' : '') + '</p>').join('')
    + (analysis.checked.length ? '<h4 class="setup-paper-heading">输入的参考论文</h4><ul class="setup-paper-list" role="list">' + analysis.checked.map(({ input, paper }) => paper
      ? '<li><a href="https://arxiv.org/abs/' + esc(paper.id) + '" target="_blank" rel="noopener noreferrer">'
      + esc(paper.title) + '</a><small>' + esc(paper.categories.join(' · ')) + '</small>'
      + (paper.keywords?.length ? '<small>作者关键词 · ' + esc(paper.keywords.join(' · ')) + '</small>' : '') + '</li>'
      : '<li>' + esc(input) + '<small>本次未核验成功</small></li>').join('') + '</ul>' : '')
    + (analysis.relatedPapers.length ? '<h4 class="setup-paper-heading">命中的论文样本</h4><ul class="setup-paper-list" role="list">' + analysis.relatedPapers.map(paper => {
      const url = setupPaperUrl(paper);
      return '<li>' + evidenceLink(url, paper.title) + '<small>' + (analysis.archivePaperIds.includes(paper.id) ? '不限日期检索' : '近月样本')
        + ' · ' + (url.startsWith('https://openalex.org/') ? 'OpenAlex' : 'arXiv:' + esc(paper.id))
        + (analysis.paperScores[paper.id] ? ' · 排序分 ' + analysis.paperScores[paper.id] : '') + '</small></li>';
    }).join('') + '</ul>' : '')
    + [...incomplete, ...analysis.warnings].map(message => '<p class="settings-help" role="status">' + esc(message) + '</p>').join('')
    + '</div></details>';
}

function review(snapshot: Snapshot, selection: Selection, analysis?: Analysis) {
  const boards = (analysis?.suggestedCategories ?? selection.categories)
    .map(code => option('arxivCategory', code, code, arxivCategoryNames.get(code)));
  const keywords = analysis ? keywordGroups(analysis) : [];
  const clueLink = (clue: { title: string; url?: string }) => clue.url ? evidenceLink(clue.url, clue.title) : esc(clue.title);
  const keywordNote = (terms: string[]) => terms.length ? '<small>关联词 · ' + esc(terms.join(' · ')) + '</small>' : '';
  const keywordKey = (term: string) => folded(term).replace(/[\s-]+/g, '');
  const clueTerms = new Map(analysis?.discoveryCoverage.map(clue => [clue.id, clue.keyword
    ?? (/^兴趣方向 · (.+)$/.exec(clue.title)?.[1])]));
  const keywordOptions = analysis?.keywords.map(item => {
    const labels = (item.directions ?? [item.term]).map(keywordKey);
    return { choice: setupKeywordChoice(item), labels, keys: [...labels, ...item.aliases.map(keywordKey)] };
  }) ?? [];
  function linkedKeywords(item: { clueIds: string[]; keywords: string[] }) {
    const clues = item.clueIds.map(id => clueTerms.get(id));
    const terms = clues.flatMap(term => term ? [keywordKey(term)] : []);
    const legacyTerms = clues.length === 0 || terms.length < clues.length ? item.keywords.map(keywordKey) : [];
    return keywordOptions.filter(({ labels, keys }) => labels.some(label => terms.includes(label))
      || keys.some(key => legacyTerms.includes(key))).map(({ choice }) => choice);
  }
  const tracked = new Map(snapshot.repositories.map(item => [item.repository.toLowerCase(), item.repository]));
  const followed = new Map(snapshot.authors.flatMap(item => item.identities.filter(identity => identity.namespace === 'x')
    .map(identity => [identity.value.toLowerCase(), item.id] as const)));
  const paperProjects = setupPaperRepositories(analysis?.checked ?? []);
  const suggested = new Map(analysis?.suggestedRepositories.map(item => [folded(item.repository), item]));
  function projectOption(repository: string, project: string, description: string, evidence: string, keywords: string[] = []) {
    const key = folded(repository);
    const existing = tracked.get(key);
    return '<div>' + option(existing ? 'repository' : 'newRepository', existing ?? repository, project, description,
      true, 'repository:' + key, keywords) + '<div class="setup-option-evidence">' + evidence + '</div></div>';
  }
  const declared = [...paperProjects.values()].map(repo => {
    const item = suggested.get(folded(repo.key));
    const name = item?.project ?? repo.fullName.split('/')[1];
    const description = repo.provider === 'gitcode' ? 'GitCode · ' + repo.fullName : repo.fullName;
    const sources = repo.papers.map(paper => '<small>来源论文 · ' + evidenceLink(setupPaperUrl(paper), paper.title) + '</small>').join('');
    return projectOption(repo.key, name, description, '<small>' + evidenceLink(repo.url, '论文代码')
      + (item?.stars !== undefined ? ' · ' + item.stars.toLocaleString('zh-CN') + ' 星' : '') + '</small>' + sources);
  });
  const related = analysis?.suggestedRepositories.filter(item => !paperProjects.has(folded(item.repository))).map(item => {
    const evidence = evidenceLink(item.source, /\/pull\/\d+$/.test(item.source) ? '相关合入记录' : '项目文档');
    const clues = analysis.discoveryCoverage.filter(clue => clue.url && item.clueIds.includes(clue.id)).map(clueLink);
    const excerpt = item.excerpt ? (item.excerpt.length > 210 ? item.excerpt.slice(0, 209).trimEnd() + '…' : item.excerpt) : '';
    return projectOption(item.repository, item.project, item.repository, keywordNote(item.keywords) + '<small>' + evidence
      + (item.stars !== undefined ? ' · ' + item.stars.toLocaleString('zh-CN') + ' 星' : '') + '</small>'
      + (excerpt ? '<small>' + esc(excerpt) + '</small>' : '')
      + clues.map(clue => '<small>按论文关键词推荐 · ' + clue + '</small>').join(''), linkedKeywords(item));
  }) ?? [];
  const repositories = analysis ? [...declared, ...related]
    : snapshot.repositories.filter(item => selection.repositories.includes(item.repository))
      .map(item => option('repository', item.repository, item.project, item.repository))
      .concat(selection.newRepositories.map(item => option('newRepository', item, item)));
  const accounts = analysis ? analysis.socialAccounts.map(item => {
    const key = item.handle.toLowerCase();
    const existing = followed.get(key);
    const field = existing ? 'author' : item.kind === 'organization' ? 'newOrganization' : 'newAuthor';
    const value = existing ?? item.name + ' | @' + item.handle;
    const title = '@' + item.handle + (item.verified ? '' : ' · 归属待核对');
    const choice = option(field, value, item.name, title, true, 'account:' + key, linkedKeywords(item));
    const links = [evidenceLink('https://x.com/' + item.handle, 'X 主页'),
      ...(item.profile && !item.profile.startsWith('https://x.com/') ? [evidenceLink(item.profile, '账号依据')] : [])];
    const evidence = item.evidence.map(source => '<small>' + esc(source.role) + ' · ' + evidenceLink(source.url, source.title) + '</small>').join('');
    return '<div class="setup-author">' + choice + '<div class="setup-option-evidence">' + keywordNote(item.keywords) + evidence
      + '<small>' + links.join(' · ') + '</small></div></div>';
  }) : snapshot.authors.filter(item => selection.authors.includes(item.id)).map(item => option('author', item.id, item.name,
    item.identities.flatMap(identity => identity.namespace === 'x' ? ['@' + identity.value] : []).join(' · ')))
      .concat(selection.newAuthors.map(item => option('newAuthor', item, item)),
        selection.newOrganizations.map(item => option('newOrganization', item, item)));
  const repoNote = analysis && !repositories.length ? '<p class="settings-help">本轮未筛出可跟踪的仓库。</p>' : '';
  return '<section class="setup-review" aria-labelledby="setup-review-title"><h3 id="setup-review-title">采集建议</h3>'
    + '<div class="settings-list">'
    + group('arXiv RSS 板块', boards)
    + group('论文方向与关键词', keywords, analysis && !keywords.length
      ? '<p class="settings-help">本轮没有找到达到样本要求的关键词。</p>' : '')
    + group('关注项目', repositories, repoNote)
    + (analysis || accounts.length ? group('社媒账号', accounts, accounts.length ? ''
      : '<p class="settings-help">本轮没有可勾选的账号。</p>') : '')
    + (analysis ? report(analysis) : '') + '</div></section>'
    + '<div class="settings-save"><button name="action" value="apply" type="submit">应用勾选项</button></div>';
}

export function collectionSetupForm(snapshot: Snapshot, selection: Selection, analysis?: Analysis, job?: { id: string }, draftId?: string) {
  return '<div class="settings-section-head"><h2>' + setupPageTitle + '</h2></div>'
    + '<form method="post" action="/configure?tab=setup" class="setup-form" data-collection-setup>'
    + '<input type="hidden" name="version" value="' + esc(snapshot.version) + '">'
    + (draftId ? '<input type="hidden" name="setupDraft" value="' + esc(draftId) + '">' : '')
    + '<div class="settings-list settings-form setup-inputs">'
    + '<div class="setup-input-field"><label for="setup-interests">感兴趣的方向</label>'
    + '<textarea id="setup-interests" name="interests" aria-describedby="setup-interests-help" maxlength="1000" rows="1">'
    + esc(selection.interests) + '</textarea>'
    + '<small id="setup-interests-help">支持中英文，用顿号、逗号、分号或换行分隔。</small></div>'
    + '<div class="setup-input-field"><label for="setup-reference-papers">参考论文</label>'
    + '<textarea id="setup-reference-papers" name="examples" aria-describedby="setup-reference-help" maxlength="' + maxSetupReferenceChars + '" rows="1">'
    + esc(selection.examples) + '</textarea>'
    + '<div class="setup-input-actions"><div class="setup-input-notes">'
    + '<small id="setup-reference-help">支持完整论文标题、arXiv 链接或编号，换行分隔。</small>'
    + '<p class="settings-help setup-status' + (job ? ' visually-hidden' : '') + '" role="status"'
    + (job ? ' data-setup-job="' + esc(job.id) + '">分析中' : '>') + '</p>'
    + '</div><button name="action" value="analyze" type="submit"' + (job ? ' disabled>分析中' : '>分析并验证') + '</button></div></div></div>'
    + (analysis || selection.confirmed ? review(snapshot, selection, analysis) : '') + '</form>';
}

export const collectionSetupClient = String.raw`
for (const setup of document.querySelectorAll('[data-collection-setup]')) {
  const status = setup.querySelector('.setup-status');
  const job = status.dataset.setupJob;
  if (job) {
    const address = '/api/settings/setup/status?job=' + encodeURIComponent(job);
    const poll = async () => {
      try {
        const response = await fetch(address, { signal });
        const update = response.ok ? await response.json() : null;
        if (signal.aborted) return;
        if (response.status === 404 || (update && update.status !== 'running')) {
          location.replace('/configure?tab=setup');
          return;
        }
      } catch {
        if (signal.aborted) return;
      }
      if (!signal.aborted) timer = setTimeout(poll, 2000);
    };
    let timer = setTimeout(poll, 1000);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    continue;
  }
  const draftId = setup.elements.namedItem('setupDraft')?.value;
  if (draftId) {
    const storageKey = 'ai-infra:setup-selections';
    const choices = [...setup.querySelectorAll('.setup-review input[type="checkbox"]')];
    const keyFor = input => input.dataset.setupChoice || input.name + ':' + input.value;
    const keywords = new Map(choices.filter(input => input.name === 'keyword').map(input => [input.value, input]));
    const links = new Map(choices.filter(input => input.dataset.setupKeywords).map(input => [
      input, JSON.parse(input.dataset.setupKeywords).map(term => keywords.get(term)).filter(Boolean)
    ]));
    let changed = new Map();
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey));
      if (saved?.id === draftId) changed = new Map(saved.choices);
    } catch {}
    const defaultChoice = input => {
      const triggers = links.get(input);
      return input.defaultChecked && (!triggers?.length || triggers.some(keyword => keyword.checked));
    };
    const restore = input => { input.checked = changed.get(keyFor(input)) ?? defaultChoice(input); };
    for (const input of choices) if (!links.has(input)) restore(input);
    for (const input of links.keys()) restore(input);
    onPage(setup, 'change', event => {
      const input = event.target;
      if (!choices.includes(input)) return;
      const key = keyFor(input);
      if (input.checked === defaultChoice(input)) changed.delete(key);
      else changed.set(key, input.checked);
      if (input.name === 'keyword') for (const recommendation of links.keys()) restore(recommendation);
      try { sessionStorage.setItem(storageKey, JSON.stringify({ id: draftId, choices: [...changed] })); } catch {}
    });
  }
  let submitting = false;
  onPage(setup, 'submit', event => {
    if (submitting) return event.preventDefault();
    submitting = true;
    setup.setAttribute('aria-busy', 'true');
    if (event.submitter?.value === 'analyze') {
      event.submitter.textContent = '分析中';
      status.classList.add('visually-hidden');
      status.textContent = '分析中';
    } else status.textContent = '正在保存采集设置。';
  });
}
`;
