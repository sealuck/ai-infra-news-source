import { publicSourceUrl } from '../app/public-feed.js';
import { xPostContext } from '../core/x-post.js';
import { decodeHtml, plainText } from './arxiv.js';

export type FigureCandidate = { source: string; image: string; description: string; score: number };
export type FigureSource = { source: string; url: string; payload: Record<string, unknown> };

const technical = /\b(?:charts?|graphs?|plots?|curves?|diagrams?|schematics?|workflow|architecture|pipelines?|timeline|profil(?:er|ing)|scaling|speedup|throughput|latency|performance|benchmarks?|tflops|qps|ttft|p95|comparison|breakdown|data flow|tokens?\/s)\b|架构|吞吐|延迟|时延|性能对比|加速比|流程图|示意图|基准测试/i;
const decoration = /(?:^|[\W_])(?:avatar|logo|icons?|emoji|badges?|tracking|gravatar|sponsors?|banners?|profile|headshot|portrait|poster|advertisement|adverts?|conference photo|social.card|cover|featured|teaser|thumbnail|og.image|hero|promo|webinar|wallpaper|screenshot)(?:$|[\W_])|海报|广告|头像|封面/i;
const text = (x: unknown) => typeof x === 'string' ? x.trim() : '';
const fields = (x: unknown) => x && typeof x === 'object' ? x as Record<string, unknown> : {};

function overlap(terms: string, article: string) {
  const keywords = new Set(terms.toLowerCase().match(/[a-z0-9][a-z0-9+-]{2,}/g));
  const context = article.toLowerCase();
  const metrics = [[/吞吐/, /throughput/i], [/延迟|时延/, /latency|ttft/i], [/缓存/, /cach/i],
    [/增量|更新/, /incremental|update|publish/i], [/嵌入/, /embedding/i], [/内存|显存/, /memory/i],
    [/推理|部署/, /serving|inference|deployment/i], [/训练/, /train/i]];
  const specific = [...keywords].filter(k => context.includes(k) && !/^(?:the|for|and|gpu|cpu|nvidia|amd|figure|with)$/.test(k));
  return Math.min(5, specific.length) + metrics.filter(([zh, en]) => zh.test(context) && en.test(terms)).length;
}

export function figureUrl(raw: string, base?: string) {
  const url = URL.parse(raw, base);
  if (!raw || !url || url.port || !publicSourceUrl(url.href)) return;
  url.search = '';
  url.hash = '';
  return url.href;
}

// Some blogs use nested article elements for each subsection of the same post.
function articleBody(html: string) {
  let depth = 0;
  let start = 0;
  for (const m of html.matchAll(/<\/?article\b[^>]*>/gi)) {
    if (m[0][1] !== '/') {
      if (depth === 0) start = m.index + m[0].length;
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0) return html.slice(start, m.index);
    }
  }
  return html.slice(start);
}

// Prefer the text of a figure over the page's sharing card. Never run remote markup.
export function articleFigures(html: string, source: string, digest: string): FigureCandidate[] {
  if (!figureUrl(source)) return [];
  const clean = html.slice(0, 512000).replace(/<!--[\s\S]*?-->|<(script|style|svg|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const body = articleBody(clean);
  const results: FigureCandidate[] = [];
  for (const match of body.matchAll(/<img\b[^>]{1,12000}>|!\[([^\]\n]{1,350})\]\((https:\/\/[^\s)]{1,2000})\)/gi)) {
    const attrs = Object.fromEntries([...match[0].matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
      .map(([, k, v, single]) => [k.toLowerCase(), decodeHtml(v ?? single)]));
    const image = figureUrl(match[2] ?? attrs['data-src'] ?? attrs.src ?? '', source);
    if (!image || image.length > 1500 || /\.(?:svg|gif|mp4|avif)$/i.test(image)
        || decoration.test(image) || Number(attrs.width) < 320 || Number(attrs.height) < 130) continue;
    const alt = text(match[1] ?? attrs.alt);
    const after = body.slice(match.index + match[0].length, match.index + match[0].length + 1500)
      .split(/<img\b|<\/figure>|<figure\b/i)[0];
    const caption = after.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1];
    const nearby = plainText(after.replace(/^(?:\s|<\/[\w-]+>)+/, '').split(/<\/(?:p|div|li|h[1-6])>/i)[0]);
    const label = caption ? plainText(caption) : nearby.match(/^(?:Fig(?:ure)?\.?\s*\d+|图\s*\d+)[.：:\s-][^。]{1,350}/i)?.[0] ?? '';
    const description = [alt, label].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const figure = /^(?:Fig(?:ure)?\.?\s*\d+|图\s*\d+)/i.test(label);
    if (description.length < 8 || decoration.test(alt) || !(technical.test(description) || figure)) continue;
    // A numbered workflow that matches the digest should beat a generic chart from the introduction.
    const score = 4 + Number(technical.test(description)) + Number(figure) + 2 * overlap(description, digest);
    results.push({ image, source, description: (alt.length >= 8 ? alt : label).slice(0, 320), score });
  }
  return results;
}

export function figureSources(records: FigureSource[], digest: string) {
  const pages = new Set<string>();
  const figures: FigureCandidate[] = [];
  function linkedBlog(raw: string) {
    const page = figureUrl(raw);
    if (!page) return;
    const { hostname, pathname } = new URL(page);
    if (/^(?:blog|blogs|engineering|eng)\./i.test(hostname) || /\/(?:blogs?|engineering|articles|posts)\//i.test(pathname)) {
      if (pathname.length > 2) pages.add(page);
    }
  }
  function photos(post: Record<string, unknown>, source: string) {
    const media = fields(post.media);
    const list = Array.isArray(media.photos) ? media.photos : Array.isArray(media.all) ? media.all : [];
    const body = text(post.text);
    for (const photo of list) {
      const item = fields(photo);
      if (item.type && item.type !== 'photo') continue;
      const image = figureUrl(text(item.url));
      if (!image || !/^https:\/\/pbs\.twimg\.com\/media\/[\w-]+\.(?:png|jpg|webp)$/i.test(image)) continue;
      const alt = text(item.altText ?? item.alt_text);
      // An unlabeled attachment needs an explicit indication that the post shows results.
      const measurements = /(?:\bbenchmark results below\b|\b(?:chart|graph|figure|diagram) (?:shows|below)\b|\b\d+(?:\.\d+)?\s*(?:×|x)\s+(?:higher|faster|speedup|better perf)|\d+\s*(?:k\s*)?(?:tok(?:ens)?\/s|qps|tps)\b|如图|实测结果如下)/i;
      if (alt ? !technical.test(alt) || decoration.test(alt) : !measurements.test(body)) continue;
      figures.push({ image, source, description: alt.slice(0, 320),
        score: alt ? 5 + overlap(alt, digest) : 1 });
    }
  }
  for (const record of records) {
    const source = figureUrl(record.url);
    if (!source) continue;
    const { payload } = record;
    if (record.source === 'official-feed') pages.add(source);
    if (record.source === 'web') linkedBlog(source);
    if (record.source === 'github-pr' || record.source === 'github-release') {
      figures.push(...articleFigures(text(payload.body), source, digest)
        .filter(f => f.image.startsWith('https://github.com/user-attachments/assets/')));
    }
    if (record.source !== 'x') continue;
    const { quotedPost, links } = xPostContext(payload);
    photos(payload, source);
    if (quotedPost) photos(fields(payload.quote), quotedPost.url);
    for (const link of [...links, ...quotedPost?.links ?? []]) linkedBlog(link);
  }
  return { pages: [...pages].slice(0, 2), figures };
}

