export function githubRepository(value: string) {
  const url = URL.parse(value);
  if (url && (url.origin !== 'https://github.com' || url.username || url.password)) return null;
  const path = (url ? url.pathname.slice(1) : value).replace(/\/$/, '').replace(/\.git$/i, '');
  return /^[a-z\d-]+\/[a-z\d_.-]+$/i.test(path) && !/\/(\.|\.\.)$/.test(path) ? path : null;
}

export function trackedRepository(value: string) {
  const url = URL.parse(value);
  if (url?.origin === 'https://gitcode.com' && !url.username && !url.password) {
    const fullName = url.pathname.slice(1).replace(/\/$/, '').replace(/\.git$/i, '');
    if (!/^[\w-]+\/[\w.-]+$/.test(fullName) || /\/(\.|\.\.)$/.test(fullName)) return null;
    const address = 'https://gitcode.com/' + fullName;
    return { key: address, fullName, url: address, provider: 'gitcode' as const };
  }
  const fullName = githubRepository(value);
  return fullName ? { key: fullName, fullName, url: 'https://github.com/' + fullName, provider: 'github' as const } : null;
}

export function repositoryLinks(text: string) {
  return [...text.matchAll(/https:\/\/(?:github|gitcode)\.com\/[\w-]+\/[\w.-]+(?:\.git)?(?=$|[\s),.;!?#"'，。；、）\]}>]|\/(?:tree|blob|releases|pull|commit|issues)\/)/gi)]
    .flatMap(match => {
      const repo = trackedRepository(match[0].replace(/\.+$/, ''));
      return repo ? [{ ...repo, index: match.index }] : [];
    });
}

export function officialCode(text: string) {
  const normalized = text.replace(/\s+/g, ' ');
  return repositoryLinks(normalized).filter(({ index }) => {
    const before = normalized.slice(Math.max(0, index - 180), index).trim();
    return /(?:\b(?:our|the|source|official)\s+(?:source\s+)?(?:code|implementation|evaluation framework|framework|artifact[s]?|repository|software|project)(?: and (?:data|agent runner|models?|benchmarks?))?|\b(?:code|implementation|artifacts?))\s*(?:(?:is |are )?(?:publicly |openly )?(?:available|released|open[- ]sourced|hosted)|can be found)?\s*(?:at|on|here)?\s*[:：(\[]?\s*$/i.test(before)
      && !/(?:baseline|based on|compare|dependenc|unofficial|third.party|prior work|previous|their|reference implementation|used? (?:the |our )?)\b[^.!?]{0,120}$/i.test(before);
  });
}

export function paperCodeRepositories(summary: unknown, evidence: { url: string; payload: Record<string, unknown>; isPaperSource: boolean }[]) {
  const data = summary as { researchLinks?: unknown } | null;
  const links = Array.isArray(data?.researchLinks) ? data.researchLinks : [];
  const repositories = new Map<string, string>();
  function add(url: unknown, label: unknown) {
    if (typeof url !== 'string' || typeof label !== 'string'
      || /基线|依赖|第三方|合作方|背景|往作|此前|对比|计划|待发布|unofficial|baseline|dependency/i.test(label)
      || !/配套(?:开源)?代码|论文(?:的)?(?:实现|代码)|代码已公开|官方(?:代码|实现|仓库)|开源仓库|Git(?:Hub|Code) 仓库|official implementation|paper (?:code|implementation)/i.test(label)) return;
    const repo = trackedRepository(url);
    if (repo) repositories.set(repo.key.toLowerCase(), repo.key);
  }
  for (const link of links) add(link?.url, link?.label);
  for (const source of evidence) {
    add(source.url, source.payload.digestLabel);
    if (!source.isPaperSource) continue;
    for (const value of [source.payload.abstract, source.payload.comment]) {
      if (typeof value === 'string') for (const repo of officialCode(value)) repositories.set(repo.key.toLowerCase(), repo.key);
    }
  }
  return [...repositories.values()].slice(0, 8);
}
