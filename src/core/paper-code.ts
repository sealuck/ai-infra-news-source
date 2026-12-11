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

export function paperCodeRepositories(summary: unknown, evidence: { url: string; payload: Record<string, unknown>; isPaperSource: boolean }[]) {
  const data = summary as { researchLinks?: unknown } | null;
  const links = Array.isArray(data?.researchLinks) ? data.researchLinks : [];
  const urls: string[] = [];
  function add(url: unknown, label: unknown) {
    if (typeof url === 'string' && typeof label === 'string' &&
      /配套(?:开源)?代码|论文(?:的)?(?:实现|代码)|代码已公开|official implementation|paper (?:code|implementation)/i.test(label)) urls.push(url);
  }
  for (const link of links) add(link?.url, link?.label);
  for (const source of evidence) {
    add(source.url, source.payload.digestLabel);
    if (!source.isPaperSource) continue;
    for (const value of [source.payload.abstract, source.payload.comment]) {
      if (typeof value !== 'string') continue;
      for (const match of value.matchAll(/\b(?:(?:source )?code\s*[:：]\s*|(?:our (?:source )?code|(?:source )?code is available|code available|official implementation)\s*(?:(?:is )?available\s*)?(?:at\s+|on\s+|[:：]\s*)?)(https:\/\/github\.com\/[\w-]+\/[\w.-]+)(?=$|[\s),.;!?\]])/gi)) {
        urls.push(match[1].replace(/\.$/, ''));
      }
    }
  }
  const repositories = new Map<string, string>();
  for (const url of urls) {
    const repo = githubRepository(url);
    if (repo) repositories.set(repo.toLowerCase(), repo);
  }
  return [...repositories.values()].slice(0, 8);
}
