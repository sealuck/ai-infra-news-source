import { join } from 'node:path';
import type { EntryDraft } from '../app/entries.js';
import { readJson } from '../core/json.js';
import { root } from '../db/connection.js';
import { newsTitle } from '../core/news-title.js';

type EntrySource = EntryDraft['sources'][number];

const { titles, internal, editionContext } = readJson(join(root, 'config', 'source-presentation.json')) as {
  titles: Record<string, string>;
  internal: string[];
  editionContext: Record<string, string[]>;
};

const projects = new Map(Object.entries({
  tvm: 'Apache TVM', xla: 'OpenXLA', iree: 'IREE', tensorrt: 'TensorRT', sglang: 'SGLang',
  vllm: 'vLLM', lmcache: 'LMCache', flashinfer: 'FlashInfer', aiter: 'AITER', helion: 'Helion',
  pypto: 'PyPTO', 'torq-compiler': 'Torq Compiler', 'llvm-project': 'LLVM', triton: 'Triton',
}));

function placeholder(label: string) {
  return !label || /#\d+/.test(label)
    || /^(?:[\w-]+\.)+[a-z]{2,}$/i.test(label)
    || /^(?:GitHub(?:\s+PR)?|arxiv|digest-reference|web|x|npm|huggingface|github-\w+)$/i.test(label)
    || /^(?:正式(?:发布(?:说明)?|版本(?:页)?)|发布(?:原文|说明|版本)?|版本说明|官方(?:公告及权重入口|原帖|技术文章|代码|仓库)|原文|技术报告|论文(?:与.*|及.*)?|(?:合入|实现|PR)(?:\s*与.*)?|(?:作者|发布|实现)?原帖|代码(?:已公开)?|开源实现|权重|模型权重|基准|Labs SDK)$/i.test(label);
}

function pullRequest(url: URL) {
  if (!/^(?:www\.)?github\.com$/.test(url.hostname)) return;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|$)/i.exec(url.pathname);
  if (!match) return;
  const [, owner, repo, number] = match;
  const repository = owner + '/' + repo;
  return { number, repository, project: projects.get(repo.toLowerCase()) ?? repository,
    key: 'github.com/' + repository.toLowerCase() + '/pull/' + number };
}

function pullDescription(label: string, { project, repository, number }: NonNullable<ReturnType<typeof pullRequest>>) {
  let detail = label.trim();
  const normalized = detail.toLowerCase();
  const leading = [repository, project].find(name => normalized.startsWith(name.toLowerCase())
    && (detail.length === name.length || /[\s·:：]/.test(detail[name.length])));
  if (leading) detail = detail.slice(leading.length).replace(/^[\s·:：]+/, '');
  const identifier = new RegExp('^(?:PR\\s*)?#?' + number + '(?=$|[\\s的·:：])', 'i');
  detail = detail.replace(identifier, '').replace(/^(?:\s*的\s*|[\s·:：]+)/, '');
  if (/^(?:(?:上游|相关)?合入记录|核验材料|出处|(?:PR\s*)?#\d+)$/i.test(detail)) return '';
  return !/#\d+/.test(detail) && placeholder(detail) ? '' : detail;
}

function sourceName(url: URL, label: string, entryTitle: string, pullTitles: Map<string, string>) {
  const host = url.hostname.replace(/^www\./, '');
  const path = url.pathname.replace(/\/$/, '');
  const key = host + (host === 'github.com' ? path.toLowerCase() : path);
  if (label === 'official-feed') return titles[key] ?? host;
  const pull = pullRequest(url);
  if (pull) {
    const upstream = pullTitles.get(pull.key)?.replace(/^(?:\[[^\]\r\n]+\]\s*)+/, '') ?? '';
    const detail = pullDescription(label, pull) || pullDescription(titles[pull.key] ?? '', pull) || pullDescription(upstream, pull);
    return pull.project + ' #' + pull.number + (detail ? ' · ' + detail : '');
  }
  if (!label || /^(?:核验材料|出处)$/.test(label)) {
    if (Object.hasOwn(titles, key)) return titles[key];
    const arxiv = /^\/(abs|pdf|html)\/([^/]+)$/.exec(path);
    if (host === 'arxiv.org' && arxiv) return 'arXiv ' + arxiv[2] + (url.hash ? ' · ' + url.hash.slice(1) : '');
    return host + (path || url.search || url.hash ? ' · ' + (path + url.search + url.hash) : '');
  }
  if (!placeholder(label)) return label;
  if (Object.hasOwn(titles, key)) return titles[key];

  const subject = entryTitle.replace(/^论文[：:｜]\s*/, '');
  if (host === 'github.com') {
    const [, , repo, kind, route, tag] = url.pathname.split('/');
    const project = projects.get(repo?.toLowerCase()) ?? repo;
    if (project && kind === 'releases' && route === 'tag' && tag) {
      return project + ' ' + tag.replace(/^v(?=\d)/i, '') + ' 发布说明';
    }
    if (kind === 'pull' || kind === 'issues') return subject + ' · GitHub';
    if (project && kind === 'releases') return project + ' · 版本列表';
    if (project && !kind) return project + ' · 代码仓库';
  }
  if (host === 'arxiv.org') return 'arXiv · ' + subject;
  if (host === 'x.com' || host === 'twitter.com') {
    return 'X · @' + url.pathname.split('/')[1];
  }
  if (host === 'huggingface.co' && !path.startsWith('/blog/')) {
    return 'Hugging Face · ' + path.split('/').at(-1);
  }
  return host + ' · ' + subject;
}

export function displaySources(sources: EntrySource[], entry: { id: string; title: string; evidence?: { url: string; title?: string | null }[] }) {
  const hidden = new Set([...internal, ...(Object.hasOwn(editionContext, entry.id) ? editionContext[entry.id] : [])]);
  const links = new Map<string, EntrySource>();
  const pullTitles = new Map<string, string>();
  for (const source of entry.evidence ?? []) {
    const url = URL.parse(source.url);
    const pull = url && pullRequest(url);
    if (pull && source.title) pullTitles.set(pull.key, newsTitle(source.title).replace(/\s+/g, ' '));
  }
  for (const source of sources) {
    const url = URL.parse(source.url);
    const label = newsTitle(source.label);
    if (!url || url.protocol !== 'https:' || url.username || url.password
      || hidden.has(url.href) || (url.hostname === 'chatgpt.com' && url.pathname.startsWith('/space/'))
      || /^原日报汇总/.test(label) || links.has(url.href)) continue;
    links.set(url.href, { url: url.href, label: sourceName(url, label, newsTitle(entry.title), pullTitles) });
  }
  return [...links.values()];
}

export function paperCardSources(sources: EntrySource[], eventId: string, version: string) {
  const id = /^arxiv:(\d{4}\.\d{4,5})$/.exec(eventId)?.[1];
  const authorPages = sources.filter(source => /作者(?:个人)?主页|(?:author|personal) (?:home\s?page|website)/i.test(source.label));
  if (!id) return sources;
  const key = id + (/^v[1-9]\d*$/.test(version) ? version : '');
  return [{ label: 'arXiv', url: 'https://arxiv.org/abs/' + key },
    { label: 'Kimi 预读', url: 'https://papers.cool/arxiv/' + id }, ...authorPages];
}

export function stripPaperSourceNotes(text: string) {
  return text.split('\n').map(line => line.replace(
    /(^|[。！？]\s*)(?:作者(?:个人)?主页|论文与实验设置)\s*[。.]?\s*$/, '$1').trimEnd()).join('\n').trim();
}

export function trimSourceFooters(text: string, sources: EntrySource[]) {
  const labels = [...new Set(sources.map(source => source.label.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (!labels.length) return text;
  const source = '[（(]?(?:' + labels.map(label => label.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&')).join('|') + ')[）)]?';
  const tail = new RegExp('(^|[。！？]\\s*|\\n)\\s*((?:出处\\s*[：:]?\\s*)?' + source
    + '(?:\\s*[·、，,]\\s*' + source + ')*[。.]?)\\s*$');
  return text.split(/\n\s*\n/).map(paragraph => paragraph.replace(tail, (match, prefix: string, footer: string) => {
    const first = labels.find(label => footer.startsWith(label));
    if (/^(?:出处|[（(])/.test(footer) || footer.includes(' · ') || (first && placeholder(first))) return prefix.trimEnd();
    return match;
  })).filter(Boolean).join('\n\n');
}
