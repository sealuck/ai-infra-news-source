const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function httpsLink(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

function linkedUrls(post: Record<string, unknown>) {
  const facets = list(fields(post.raw_text).facets).map(facet => fields(facet).replacement);
  const plainLinks = typeof post.text === 'string' ? post.text.match(/https:\/\/[^\s<>"\]]+/g) ?? [] : [];
  const links = [...list(post.links), ...list(post.urls), ...list(fields(post.entities).urls), ...facets, ...plainLinks];
  return [...new Set(links.flatMap(value => {
    const item = fields(value);
    const raw = item.expanded_url ?? item.expandedUrl ?? item.url ?? value;
    const url = httpsLink(typeof raw === 'string' ? raw.replace(/[),.;]+$/, '') : raw);
    return url && url.hostname !== 't.co' ? [url.href] : [];
  }))];
}

export function xPostContext(post: Record<string, unknown>) {
  const quote = fields(post.quote);
  const handle = fields(quote.author).screen_name;
  const id = quote.id;
  const url = httpsLink(quote.url) ?? (typeof handle === 'string' && /^[\w]{1,15}$/.test(handle)
    && typeof id === 'string' && /^\d{1,20}$/.test(id) ? new URL('https://x.com/' + handle + '/status/' + id) : null);
  const quotePath = url && ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'].includes(url.hostname)
    ? /^\/(?:([a-z0-9_]{1,15})|i\/web)\/status\/(\d{1,20})\/?$/i.exec(url.pathname) : null;
  const quotedPost = quotePath ? {
    url: 'https://x.com/' + (quotePath[1] ?? 'i/web') + '/status/' + quotePath[2], author: quotePath[1],
    text: typeof quote.text === 'string' ? quote.text.trim().slice(0, 2000) : '',
    links: linkedUrls(quote),
  } : undefined;
  const reply = httpsLink(fields(post.replying_to).url)?.href;
  const links = linkedUrls(post).filter(link => link !== quotedPost?.url && link !== reply);
  return { quotedPost, links };
}
