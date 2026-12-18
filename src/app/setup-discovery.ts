import { setTimeout as delay } from 'node:timers/promises';
import { setupPaperUrl, type SetupPaper } from '../collectors/arxiv-setup.js';
import { plainText, readHtml, SourceHttpError } from '../collectors/arxiv.js';
import { githubRepository } from '../core/paper-code.js';
import { folded } from '../core/search.js';
import { searchAssistantWeb } from './assistant-web-search.js';

type ReadSource = (url: string) => Promise<string>;
export type SetupResearcher = { name: string; orcid?: string; affiliations?: string[] };
export type SetupWork = { title: string; url: string; abstract?: string; citations?: number; year?: number;
  authors: SetupResearcher[]; paper?: SetupPaper; arxivId?: string; terms?: string[] };
type RepositoryChange = { login: string; url: string; title: string };
export type SetupContribution = RepositoryChange & { clueId: string; keyword: string };
type Repository = { repository: string; project: string; source: string; excerpt: string; readme: string; stars?: number; forks?: number; terms: string[];
  documented?: boolean; changes?: RepositoryChange[] };
export type SetupDiscoveryScope = { id: string; title: string; terms: string[]; context?: string[]; implementations?: string[]; paper?: SetupPaper;
  acceleratorKernel?: boolean;
  changeSearch?: { term: string; repositories: string[] }; verifiedPapers?: SetupPaper[] };
const github = 'https://api.github.com';
const githubSearch = github + '/search/repositories';
const githubIssues = github + '/search/issues';
const merge = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map(item => [key(item), item])).values()];

export function setupTermMatch(text: string, term: string) {
  const phrase = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s-]+/g, '[\\s-]+');
  return new RegExp('(?:^|[^a-z0-9])' + phrase + '(?:s|es)?(?=$|[^a-z0-9])', 'i').test(text);
}

function urlWith(base: string, query: Record<string, string>) {
  return base + '?' + new URLSearchParams(query);
}

type GitHubItem = { full_name?: string; name?: string; description?: string; private?: boolean; archived?: boolean;
  disabled?: boolean; fork?: boolean; size?: number; stargazers_count?: number; forks_count?: number; pushed_at?: string };

export function hasSetupRepositoryAdoption({ stars = 0, forks = 0 }: { stars?: number; forks?: number }) {
  return stars >= 25 || forks >= 5;
}

function availableRepository(item: GitHubItem) {
  return item.private === false && !item.archived && !item.disabled && !item.fork && item.size !== 0;
}

function recentRepositoryActivity(timestamp: number, now: Date) {
  const daysAgo = (now.valueOf() - timestamp) / 86_400_000;
  return daysAgo >= 0 && daysAgo <= 365;
}

function repositoryAdoption(item: GitHubItem) {
  return { stars: item.stargazers_count, forks: item.forks_count };
}

async function mergedRepositoryMetadata(repository: string, read: ReadSource): Promise<GitHubItem> {
  const metadata = await read(github + '/repos/' + repository).then(body => JSON.parse(body) as GitHubItem).catch(() => undefined);
  if (metadata && folded(metadata.full_name ?? '') === folded(repository)) return metadata;
  const page = await read('https://github.com/' + repository);
  const counts = [...page.matchAll(/"stargazerCount":(\d+),([^{}]{0,220})"stargazersPath":"([^"]+)"/g)]
    .find(match => folded(match[3]) === '/' + folded(repository) + '/stargazers');
  if (!counts) throw new Error('Missing GitHub repository metadata');
  const forks = /"forksCount":(\d+)/.exec(counts[2]);
  return { private: false, archived: /This repository has been archived/i.test(page), fork: /forked from\s*<a\b/i.test(page),
    stargazers_count: Number(counts[1]),
    forks_count: forks ? Number(forks[1]) : undefined };
}

export function setupGitHubSearchReader(read: ReadSource, onQuota: () => void) {
  let resumeAt = 0;
  const lanes = Array.from({ length: 3 }, () => Promise.resolve());
  let nextLane = 0;
  async function waitForQuota() {
    const remaining = resumeAt - Date.now();
    if (remaining > 0) await delay(remaining);
  }
  return (url: string) => {
    const lane = nextLane++ % lanes.length;
    const pending = lanes[lane].then(async () => {
      await waitForQuota();
      try {
        return await read(url);
      } catch (error) {
        if (!(error instanceof SourceHttpError) || !error.githubQuotaExhausted || error.retryAfterMs === undefined
          || error.retryAfterMs > 65_000) throw error;
        resumeAt = Math.max(resumeAt, Date.now() + error.retryAfterMs + 300);
        onQuota();
        await waitForQuota();
        return read(url);
      }
    });
    lanes[lane] = pending.then(() => undefined, () => undefined);
    return pending;
  };
}

async function repositoryResults(term: string, read: ReadSource, now: Date, descriptionOnly: boolean, context?: string,
  exactName = false, upstream: string[] = []): Promise<{ repositories: Repository[]; partial: boolean }> {
  const words = term.match(/[a-z\d][a-z\d+.-]*/gi) ?? [];
  const significant = words.filter(word => !/^(?:a|an|and|for|in|of|the|to|with)$/i.test(word));
  const query = significant.length >= 3 ? significant.join(' ') : '"' + term + '"';
  const matches = (value: string) => setupTermMatch(value, term)
    || significant.length >= 2 && significant.every(word => setupTermMatch(value, word));
  const searches = context ? query + ' "' + context + '"' : query;
  const fields = exactName ? 'name' : descriptionOnly ? 'name,description' : 'name,description,readme';
  const address = urlWith(githubSearch, { q: searches + ' in:' + fields + ' archived:false fork:false', per_page: '20' });
  const data = await read(address).then(body => JSON.parse(body) as { items: GitHubItem[] })
    .catch(error => { if (!upstream.length) throw error; return undefined; });
  const items = data?.items ?? [];
  // Project names often differ from the technique. Verify suggested upstreams
  // directly, even when no merged PR has the technique in its title.
  const missing = upstream.filter(repo => !items.some(item => folded(item.full_name ?? '') === folded(repo)));
  const direct = await Promise.allSettled(missing.map(repo => mergedRepositoryMetadata(repo, read)));
  const nameKey = (value: string) => folded(value).replace(/[-_\s]+/g, '');
  const candidates = [...direct.flatMap(result => result.status === 'fulfilled' ? [result.value] : []), ...items]
    .filter(item => (!exactName || nameKey(item.name ?? '') === nameKey(term))
    && availableRepository(item) && hasSetupRepositoryAdoption(repositoryAdoption(item))
    && recentRepositoryActivity(Date.parse(item.pushed_at ?? ''), now));
  const priority = (item: GitHubItem) => Number(upstream.some(repo => folded(item.full_name ?? '') === folded(repo))) * 2
    + Number(matches((item.name ?? '') + ' ' + (item.description ?? '')));
  candidates.sort((a,b) => priority(b) - priority(a));
  const found = await Promise.allSettled(candidates.slice(0, 10).map(async item => {
    const repository = githubRepository(item.full_name ?? '');
    if (!repository) return null;
    let source = 'https://github.com/' + repository;
    let excerpt = item.description ?? '';
    const descriptionMatches = exactName || matches((item.name ?? '') + ' ' + excerpt);
    const raw = 'https://raw.githubusercontent.com/' + repository + '/HEAD/README.md';
    const readme = await read(raw).catch(async () => {
      if (descriptionMatches) return '';
      const { content, encoding } = JSON.parse(await read(github + '/repos/' + repository + '/readme'));
      return encoding === 'base64' && typeof content === 'string' && content.length <= 400_000
        ? Buffer.from(content, 'base64').toString('utf8') : '';
    });
    if (!descriptionMatches) {
      const lines = readme.slice(0, 300_000).split(/\n+/);
      const match = lines.findIndex((line, index) => matches(line + ' ' + (lines[index + 1] ?? '')));
      if (match < 0) return null;
      excerpt = [excerpt, lines.slice(match, match + 2).join(' ').trim()].filter(Boolean).join(' · ');
      source += '#readme';
    }
    const summary = plainText(excerpt || readme.slice(0, 2000)).replace(/\*\*([^*]+)\*\*/g, '$1').slice(0, 680);
    const nameMatches = nameKey(repository.split('/')[1]) === nameKey(term);
    const implementation = /\b(?:compilers?|compiling|runtime|implementation|implements|framework|library|engine)\b/i;
    const introduction = plainText(readme.slice(0, 5_000));
    const documented = setupTermMatch(introduction, term)
      && ((setupTermMatch(item.description ?? '', term) && implementation.test(summary + ' ' + introduction)) || (nameMatches && implementation.test(introduction)))
      && !/\b(?:tutorial|coursework|curated list|paper list|reading list|awesome)\b/i.test(summary);
    return { repository, project: item.name || repository.split('/')[1], source, excerpt: summary,
      readme: plainText(readme.slice(0, 40_000)), ...repositoryAdoption(item), terms: [term], documented };
  }));
  return { repositories: found.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []),
    partial: !data || [...direct, ...found].some(result => result.status === 'rejected') };
}

async function changedRepositories({ term, repositories }: NonNullable<SetupDiscoveryScope['changeSearch']>, read: ReadSource, now: Date) {
  const scopes = repositories.map(repository => 'repo:' + repository).join(' ');
  const query = ['"' + term + '"', 'in:title', 'is:pr', 'is:merged', 'is:public', scopes].filter(Boolean).join(' ');
  const data = JSON.parse(await read(urlWith(githubIssues, { q: query, per_page: '12' }))) as {
    items?: { html_url?: string; title?: string; body?: string; pull_request?: { merged_at?: string }; user?: { login?: string } }[];
  };
  const projects = new Map<string, Repository & { lastMerge: number }>();
  for (const item of data.items ?? []) {
    const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+$/.exec(item.html_url ?? '')?.[1];
    const title = item.title?.trim();
    const mergedAt = Date.parse(item.pull_request?.merged_at ?? '');
    if (!repo || !title || !setupTermMatch(title, term) || !Number.isFinite(mergedAt)) continue;
    if (repositories.length && !repositories.some(repository => folded(repository) === folded(repo))) continue;
    const key = folded(repo);
    const project = projects.get(key) ?? { repository: repo, project: repo.split('/')[1], source: item.html_url!,
      excerpt: plainText(title + ' · ' + (item.body ?? '').slice(0, 500)).slice(0, 680),
      readme: '', terms: [term], changes: [], lastMerge: mergedAt };
    project.lastMerge = Math.max(project.lastMerge, mergedAt);
    if (item.user?.login && !/bot$/i.test(item.user.login) && !project.changes?.some(entry => folded(entry.login) === folded(item.user!.login!))) {
      project.changes?.push({ login: item.user.login, url: item.html_url!, title });
    }
    projects.set(key, project);
  }
  const checked = await Promise.allSettled([...projects.values()].map(async ({ lastMerge, ...repo }) => {
    const metadata = await mergedRepositoryMetadata(repo.repository, read);
    if (!availableRepository(metadata)) return null;
    const adoption = repositoryAdoption(metadata);
    return hasSetupRepositoryAdoption(adoption) && (recentRepositoryActivity(Date.parse(metadata.pushed_at ?? ''), now)
      || recentRepositoryActivity(lastMerge, now)) ? { ...repo, ...adoption } : null;
  }));
  return { repositories: checked.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []),
    partial: !Array.isArray(data.items) || checked.some(result => result.status === 'rejected') };
}

type OpenAlexWork = { id?: string; title?: string; doi?: string; publication_year?: number; cited_by_count?: number;
  locations?: { landing_page_url?: string }[];
  authorships?: { author?: { display_name?: string; orcid?: string }; institutions?: { display_name?: string }[] }[];
  abstract_inverted_index?: Record<string, number[]> };

const quotedTerms = (terms: string[]) => terms.map(value => '"' + value.replace(/"/g, ' ') + '"').join(' OR ');

async function indexedWorks(scope: Record<string, string>, read: ReadSource): Promise<SetupWork[]> {
  const url = urlWith('https://api.openalex.org/works', { ...scope,
    select: 'id,title,doi,locations,publication_year,cited_by_count,authorships,abstract_inverted_index' });
  const data = JSON.parse(await read(url)) as { results: OpenAlexWork[] };
  return data.results.flatMap(item => {
    if (!item.id || !/^https:\/\/openalex\.org\/W\d+$/.test(item.id) || !item.title?.trim()) return [];
    const words: string[] = [];
    for (const [word, positions] of Object.entries(item.abstract_inverted_index ?? {})) {
      for (const position of positions) if (Number.isInteger(position) && position >= 0 && position < 6000) words[position] = word;
    }
    const byline = (item.authorships ?? []).slice(0, 80).flatMap(({ author, institutions }) => author?.display_name ? [{
      name: author.display_name, orcid: author.orcid?.match(/^https:\/\/orcid\.org\/(\d{4}-\d{4}-\d{4}-[\dX]{4})$/)?.[1],
      affiliations: (institutions ?? []).flatMap(institution => institution.display_name ?? []).slice(0, 4),
    }] : []);
    const arxivId = item.doi?.match(/^https:\/\/doi\.org\/10\.48550\/arxiv\.(\d{4}\.\d{4,5})$/i)?.[1]
      ?? item.locations?.map(location => location.landing_page_url?.match(/^https?:\/\/(?:www\.)?arxiv\.org\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?)\/?$/i)?.[1]).find(Boolean);
    return [{ title: item.title.trim(), url: item.id, arxivId, abstract: words.join(' ').replace(/\s+/g, ' ').trim(), citations: item.cited_by_count,
      year: item.publication_year, authors: byline }];
  }).sort((a, b) => (b.citations ?? 0) - (a.citations ?? 0));
}

export async function searchSetupOpenAlex(terms: string[], read: ReadSource, requiresAny: string[] = [], onIncomplete?: () => void) {
  const batches = Array.from({ length: Math.ceil(terms.length / 6) }, (_, index) => terms.slice(index * 6, index * 6 + 6));
  const results = await Promise.allSettled(batches.map(batch =>
    indexedWorks({ 'search.title_and_abstract': requiresAny.length
      ? '(' + quotedTerms(batch) + ') AND (' + quotedTerms(requiresAny) + ')' : quotedTerms(batch), 'per-page': '48' }, read)));
  if (results.some(result => result.status === 'rejected')) onIncomplete?.();
  return results.flatMap(result => result.status === 'fulfilled' ? result.value : []).flatMap(work =>
    work.abstract ? [{ id: work.arxivId ?? work.url.slice('https://openalex.org/'.length), title: work.title, abstract: work.abstract, submitted: null,
      authors: work.authors.map(author => author.name), categories: [] } satisfies SetupPaper] : []);
}

function citedProjectNames(scope: SetupDiscoveryScope) {
  const prefixes = (text: string) => [...new Set((folded(text).match(/[a-z\d]{4,}/g) ?? [])
    .filter(word => !/^(?:with|from|using|based|system|framework|method)$/.test(word)).map(word => word.slice(0, 4)))];
  const main = prefixes(scope.terms[0] ?? '');
  const terms = prefixes([scope.terms[0], ...scope.implementations ?? []].filter(Boolean).join(' '));
  if (!terms.length) return [];
  const candidates = (scope.paper?.citedTitles ?? []).flatMap(title => {
    const named = /^([a-z\d][a-z\d -]{2,32}):\s+(.+)$/i.exec(title);
    if (!named) return [];
    const tokens = prefixes(named[2]);
    const score = terms.filter(term => tokens.includes(term)).length;
    const mainHits = main.filter(term => tokens.includes(term)).length;
    return score >= Math.min(2, terms.length) ? [{ name: named[1], score: score + mainHits }] : [];
  });
  return merge(candidates.sort((a, b) => b.score - a.score).map(item => item.name), folded).slice(0, 2);
}

export async function discoverSetupSources(scopes: SetupDiscoveryScope[], read: ReadSource, checkedPapers: SetupPaper[], now: Date, search: ReadSource = read) {
  const key = (term: string) => folded(term).replace(/[-\s]+/g, ' ');
  const scheduled = scopes.map(scope => merge(scope.terms, key).slice(0, 3));
  const changeScopes = scopes.filter(scope => scope.changeSearch);
  const cache = new Map<string, Promise<string>>();
  const readOnce = (url: string) => {
    const pending = cache.get(url) ?? (url.startsWith(githubSearch + '?') || url.startsWith(githubIssues + '?') ? search(url) : read(url));
    cache.set(url, pending);
    return pending;
  };
  const implementations = new Set(scopes.flatMap(scope => scope.implementations ?? []).map(key));
  const searchTerm = (term: string) => Promise.allSettled([
    repositoryResults(term, readOnce, now, implementations.has(key(term)), undefined, false,
      merge(scopes.flatMap(scope => key(scope.terms[0] ?? '') === key(term) ? scope.changeSearch?.repositories ?? [] : []), folded)),
    indexedWorks({ 'search.title_and_abstract': quotedTerms([term]), 'per-page': '8' }, readOnce)
      .then(works => works.map(work => ({ ...work, terms: [term] }))),
  ] as const);
  const searches = new Map(merge(scheduled.flatMap(terms => terms[0] ?? []), key).map(term => [key(term), searchTerm(term)]));
  const changes = new Map(changeScopes.map(scope => [scope.id, changedRepositories(scope.changeSearch!, readOnce, now).catch(() => undefined)]));
  for (const term of scheduled.flatMap(terms => terms.slice(1))) {
    if (!searches.has(key(term))) searches.set(key(term), searchTerm(term));
  }
  const focused = new Map(scopes.flatMap(scope => {
    const context = scope.context?.find(word => /^[a-z][a-z\d-]{3,18}$/i.test(word));
    if (!context) return [];
    const term = scope.terms.find(value => !setupTermMatch(value, context) && value.split(/\s+/).length <= 3);
    return term ? [[scope.id, { term, context }] as const] : [];
  })
    .map(([id, { term, context }]) => [id, repositoryResults(term, readOnce, now, false, context).catch(() => undefined)] as const));
  return Promise.all(scopes.map(async (scope, index) => {
    const queried = scheduled[index];
    const pending = queried.flatMap(term => searches.get(key(term)) ?? []);
    const citedNames = citedProjectNames(scope);
    const [results, targeted, mergedChanges, cited] = await Promise.all([Promise.all(pending), focused.get(scope.id), changes.get(scope.id),
      Promise.allSettled(citedNames.map(name => repositoryResults(name, readOnce, now, true, undefined, true)))]);
    const validated = scope.verifiedPapers ?? checkedPapers.filter(paper => scope.terms.some(term => setupTermMatch(paper.title, term)
      || setupTermMatch(paper.abstract, term)));
    const validatedWorks = validated.map((paper): SetupWork => ({ title: paper.title, url: setupPaperUrl(paper),
      abstract: paper.abstract, year: paper.submitted ? new Date(paper.submitted).getUTCFullYear() : undefined,
      authors: paper.authors.map(name => ({ name })), paper }));
    const context = (text: string) => (scope.context ?? []).filter(term => setupTermMatch(text, term)).length;
    const repos = new Map<string, Repository>();
    for (const batch of [targeted, ...cited.flatMap(result => result.status === 'fulfilled' ? [result.value] : []),
      ...results.flatMap(([result]) => result.status === 'fulfilled' ? [result.value] : []), mergedChanges]) {
      for (const repo of batch?.repositories ?? []) {
        const id = folded(repo.repository);
        const prior = repos.get(id);
        repos.set(id, prior ? { ...prior, terms: [...new Set([...prior.terms, ...repo.terms])],
          documented: prior.documented || repo.documented, stars: prior.stars ?? repo.stars, forks: prior.forks ?? repo.forks,
          changes: repo.changes ?? prior.changes } : repo);
      }
    }
    const documents = [...repos.values()].sort((a, b) => Number(!!b.documented) - Number(!!a.documented)
      || context(b.excerpt + ' ' + b.readme) - context(a.excerpt + ' ' + a.readme)
      || Number(Boolean(b.changes?.length)) - Number(Boolean(a.changes?.length))
      || Number(a.source.endsWith('#readme')) - Number(b.source.endsWith('#readme'))
      || b.terms.length - a.terms.length || (a.documented ? (b.stars ?? 0) - (a.stars ?? 0) : 0));
    const byTerm = scope.terms.map(term => documents.filter(repo => repo.terms.some(value => key(value) === key(term))));
    const documented = byTerm[0]?.find(repo => repo.documented && setupTermMatch(repo.excerpt, scope.terms[0]));
    const citedRepos = documents.filter(repo => repo.terms.some(term => citedNames.some(name => key(name) === key(term))));
    const shortlist = [...new Set([...(documented ? [documented] : []), ...citedRepos, ...documents.filter(repo => repo.changes?.length).slice(0, 3),
      ...byTerm.flatMap(matches => matches.slice(0, 2)), ...documents])].slice(0, 12);
    const papers = merge([...results.flatMap(([, result]) => result.status === 'fulfilled' ? result.value : []), ...validatedWorks], item => item.url);
    const repositoryIncomplete = cited.some(result => result.status === 'rejected' || result.value.partial)
      || (focused.has(scope.id) && (!targeted || targeted.partial)) || (changes.has(scope.id) && (!mergedChanges || mergedChanges.partial))
      || results.some(([repos]) => repos.status === 'rejected' || repos.value.partial);
    const papersIncomplete = results.some(([, works]) => works.status === 'rejected');
    return { ...scope, queried: merge([...queried, ...citedNames], key),
      repositories: shortlist, documented,
      works: papers.sort((a, b) => Number(Boolean(b.paper)) - Number(Boolean(a.paper))
        || context(b.title + ' ' + b.abstract) - context(a.title + ' ' + a.abstract)).slice(0, 16),
      repositoryIncomplete, papersIncomplete };
  }));
}

function xHandle(address: string) {
  const url = URL.parse(address);
  if (!url || url.protocol !== 'https:' || !/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname)) return;
  return url.pathname.match(/^\/([a-z\d_]{1,15})(?:\/status\/\d+)?\/?$/i)?.[1];
}

type GitHubAccount = { login?: string; type?: string; name?: string; twitter_username?: string };
type SetupProject = { repository: string; project: string; contributions?: SetupContribution[] };
type ProjectProfile = { name: string; kind: 'organization' | 'person'; handle?: string; source: string };

async function githubProfilePage(login: string, read: ReadSource) {
  const source = 'https://github.com/' + login;
  const html = await read(source).catch(() => '');
  const name = plainText(html.match(/<span\b[^>]*class=["'][^"']*\bvcard-fullname\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? '');
  const username = plainText(html.match(/<span\b[^>]*class=["'][^"']*\bvcard-username\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? '');
  const details = html.match(/<ul\b[^>]*class=["'][^"']*\bvcard-details\b[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i)?.[1] ?? '';
  const handles = new Set([...details.matchAll(/\bhref=["']([^"']+)["']/gi)].flatMap(([, url]) => xHandle(url)?.toLowerCase() ?? []));
  return { source, name, username, details, handle: handles.size === 1 ? [...handles][0] : undefined };
}

export async function setupProjectAccounts(projects: SetupProject[], read: ReadSource) {
  const profiles = new Map<string, Promise<ProjectProfile | undefined>>();
  const githubLogin = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
  function profile(login: string, fromMergedChange: boolean) {
    const key = folded(login);
    const pending = profiles.get(key);
    if (pending) return pending;
    const result = (async (): Promise<ProjectProfile | undefined> => {
      const page = fromMergedChange ? await githubProfilePage(login, read) : undefined;
      const publicProfile = page && folded(page.username) === key
        ? { name: page.name || login, kind: 'person' as const, handle: page.handle, source: page.source } : undefined;
      if (publicProfile?.handle) return publicProfile;
      const address = github + '/users/' + login;
      const account = await read(address).then(body => JSON.parse(body) as GitHubAccount).catch(() => undefined);
      if (!account || folded(account.login ?? '') !== key || !['User', 'Organization'].includes(account.type ?? '')) return publicProfile;
      const kind = account.type === 'Organization' ? 'organization' : 'person';
      let handle = account.twitter_username?.replace(/^@/, '');
      if (!handle && kind === 'person') {
        const links = await read(address + '/social_accounts').then(body => JSON.parse(body) as { url?: string }[]).catch(() => []);
        const found = [...new Set((Array.isArray(links) ? links : []).flatMap(link => xHandle(link.url ?? '')?.toLowerCase() ?? []))];
        if (found.length === 1) handle = found[0];
      }
      if (!handle && kind === 'organization') {
        const org = await read(github + '/orgs/' + login).then(body => JSON.parse(body) as GitHubAccount).catch(() => undefined);
        if (folded(org?.login ?? '') === key) handle = org?.twitter_username?.replace(/^@/, '');
      }
      return { name: account.name?.trim() || login, kind,
        handle: handle && /^[a-z\d_]{1,15}$/i.test(handle) ? handle : undefined, source: 'https://github.com/' + login };
    })().catch(() => undefined);
    profiles.set(key, result);
    return result;
  }
  const groups = await Promise.all(projects.map(async ({ repository, project, contributions = [] }) => {
    const owner = repository.split('/')[0];
    const response = contributions.length ? [] : await read(urlWith(github + '/repos/' + repository + '/contributors', { per_page: '6' }))
      .then(body => JSON.parse(body) as GitHubAccount[]).catch(() => null);
    const byClue = [...new Set(contributions.map(item => item.clueId))].map(clueId => contributions.filter(item => item.clueId === clueId));
    const relatedLogins = merge(byClue.flatMap(items => items.slice(0, 3).map(item => item.login)), folded);
    const contributors = contributions.length ? relatedLogins : (Array.isArray(response) ? response : []).flatMap(item => item.type === 'User' && item.login
      && folded(item.login) !== folded(owner) && !/bot$/i.test(item.login) ? [item.login] : []).slice(0, 3);
    const members = await Promise.all(merge([owner, ...contributors].filter(login => githubLogin.test(login)), folded).map(async login => {
      const relatedChanges = contributions.filter(entry => folded(entry.login) === folded(login));
      const account = await profile(login, relatedChanges.length > 0);
      if (!account) return null;
      const relation = relatedChanges.length ? '相关 PR 作者'
        : folded(login) === folded(owner) ? account.kind === 'organization' ? '所属组织' : '仓库所有者' : '主要贡献者';
      return { ...account, relation, project, repository, contributions: relatedChanges };
    }));
    return { repository, incomplete: !Array.isArray(response) || members.some(item => !item), members: members.flatMap(item => item ?? []) };
  }));
  return { members: groups.flatMap(group => group.members), unavailable: groups.filter(group => group.incomplete).map(group => group.repository) };
}

function affiliationMatches(biography: string, affiliation: string) {
  const label = affiliation.replace(/\s*\([^)]*\)\s*$/, '').trim();
  const institution = label.replace(/\s+(?:University|Research Institute)$/i, '');
  const initials = label.split(/\s+/).filter(word => /^[A-Z]/.test(word)).map(word => word[0]).join('');
  return (institution.length >= 5 && setupTermMatch(biography, institution))
    || (initials.length >= 3 && setupTermMatch(biography, initials));
}

async function publicXProfile(handle: string, name: string, mirrors: string[], read: ReadSource) {
  const twitter = 'https://x.com/' + handle;
  try {
    const data = JSON.parse(await read('https://api.fxtwitter.com/2/profile/' + handle));
    const profile = data?.user;
    if (data.code === 200 && folded(profile?.screen_name ?? '') === folded(handle) && folded(profile?.name ?? '') === folded(name)) {
      return { source: twitter, biography: String(profile.description ?? '') };
    }
  } catch { /* Try the configured X mirrors when the direct profile response is unavailable. */ }
  for (const mirror of mirrors) {
    const origin = URL.parse(mirror);
    if (!origin || origin.protocol !== 'https:' || origin.username || origin.password) continue;
    const source = new URL('/' + handle, origin).href;
    try {
      const html = await read(source);
      const title = plainText(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
      const identity = folded(name + ' (@' + handle + ')');
      if (!folded(title).startsWith(identity) || !/\bprofile-card-fullname\b/i.test(html)) continue;
      const biography = plainText(html.match(/<div\b[^>]*class=["'][^"']*\bprofile-bio\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? '');
      return { source, biography };
    } catch { /* Try the next mirror. */ }
  }
  return undefined;
}

async function githubAuthorSocial(login: string, author: SetupResearcher, read: ReadSource) {
  const { name, source, handle, details } = await githubProfilePage(login, read);
  if (!handle || folded(name) !== folded(author.name)) return;
  return { handle, source, verified: Boolean(author.affiliations?.some(name => affiliationMatches(plainText(details), name))) };
}

export async function findSetupSocial(author: SetupResearcher, read: ReadSource, web: typeof searchAssistantWeb, mirrors: string[]) {
  const budget = AbortSignal.timeout(9000);
  const orcid = author.orcid && /^\d{4}-\d{4}-\d{4}-[\dX]{4}$/.test(author.orcid) ? author.orcid : undefined;
  if (orcid) {
    try {
      const address = 'https://orcid.org/' + orcid;
      const person = JSON.parse(await read('https://pub.orcid.org/v3.0/' + orcid + '/person'));
      const handles = new Set<string>((person?.['researcher-urls']?.['researcher-url'] ?? [])
        .flatMap((item: { url?: { value?: string } }) => xHandle(item.url?.value ?? '') ?? []));
      if (handles.size === 1) return { handle: [...handles][0], source: address, verified: true };
    } catch { /* Fall back to open web results. */ }
  }
  const name = author.name.replace(/["\r\n]/g, ' ').slice(0, 120);
  const parts = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z\d]+/g) ?? [];
  // Name variants are lookup hints. Either the X profile or the GitHub profile must show the exact full name.
  const lookups = parts.length > 1 ? [parts.join('_'), parts.join('')].filter(handle => /^[a-z\d_]{1,15}$/.test(handle)) : [];
  const githubLookups = parts.length > 1 ? [...new Set([parts.join(''), parts[0] ?? ''])].filter(login => /^[a-z\d]{1,39}$/.test(login)) : [];
  const verify = async (handle: string) => {
    const profile = await publicXProfile(handle, author.name, mirrors, read);
    return profile && { handle, source: profile.source,
      verified: Boolean(author.affiliations?.some(affiliation => affiliationMatches(profile.biography, affiliation))) };
  };
  const [search, exactProfiles, linkedProfiles] = await Promise.all([
    web('"' + name + '" (site:x.com OR site:twitter.com)', undefined, budget).then(result => result.items).catch(() => []),
    Promise.all(lookups.map(verify)),
    Promise.all(githubLookups.map(login => githubAuthorSocial(login, author, read))),
  ]);
  const directMatch = [...linkedProfiles, ...exactProfiles].find(profile => profile?.verified);
  if (directMatch) return directMatch;
  const searched = [...new Set(search.flatMap(item => xHandle(item.url)?.toLowerCase() ?? []))]
    .filter(handle => !lookups.includes(handle)).slice(0, 2);
  const matches = [...exactProfiles, ...await Promise.all(searched.map(verify)), ...linkedProfiles].flatMap(profile => profile ?? []);
  const handles = merge(matches, profile => folded(profile.handle));
  return matches.find(profile => profile.verified) ?? (handles.length === 1 ? handles[0] : undefined);
}

export function setupDiscoveryReader(read: ReadSource, budget = AbortSignal.timeout(24_000)) {
  return read === readHtml ? (url: string) => readHtml(url, budget) : read;
}
