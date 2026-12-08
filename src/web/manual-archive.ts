import { draftFields, manualArchiveMode, type ManualPreview } from '../app/manual-archive.js';
import type { DatabaseSync } from 'node:sqlite';
import { listTopics } from '../app/queries.js';
import { esc, page, safeLink } from './views.js';

export const manualArchivePath = '/archive/add';
const kinds = [['auto', '自动判断'], ['paper', '论文'], ['technical_update', '技术资讯'], ['release', '版本发布']] as const;
const labels: Record<keyof typeof draftFields, string> = {
  title: '标题', reasonToRead: '阅读重点', digest: '列表简评', authors: '作者（每行一位）',
  affiliations: '署名单位（每行一项）', authorBackground: '作者与研究背景', problem: '研究问题',
  contributions: '主要贡献（每行一项）', approach: '方案机制', results: '结果与边界', abstractTranslation: '摘要译文',
};
const hidden = (name: string, value: string) => '<input type="hidden" name="' + name + '" value="' + esc(value) + '">';
const area = (name: string, label: string, value: string, max: number, rows = 3, required = false) =>
  '<label>' + label + '<textarea name="' + name + '" rows="' + rows + '" maxlength="' + max + '"'
  + (required ? ' required' : '') + '>' + esc(value) + '</textarea></label>';

export function manualArchivePage(db: DatabaseSync, values = new URLSearchParams(), error = '', prepared?: { id: string; preview: ManualPreview }) {
  const { preview, id } = prepared ?? {};
  const mode = preview && manualArchiveMode(preview);
  const value = (key: string) => values.get(key) ?? '';
  const errorBlock = error ? '<p class="status" role="alert">' + esc(error) + '</p>' : '';
  const entry = '<form class="manual-archive-form" action="' + manualArchivePath + '" method="post" data-manual-prepare>'
    + hidden('action', 'prepare')
    + area('links', '同一条资讯的链接（每行一个，最多 5 个）', preview?.links ?? value('links'), 10000, 3, true)
    + '<label>类型<select name="kind">' + kinds.map(([key, label]) =>
      '<option value="' + key + '"' + ((preview?.choice ?? value('kind')) === key ? ' selected' : '') + '>' + label + '</option>').join('') + '</select></label>'
    + area('material', '补充材料（可选）', preview?.material ?? value('material'), 14000)
    + '<details><summary>粘贴论文原文摘要</summary>'
    + area('originalAbstract', '原文摘要', preview?.abstract ?? value('originalAbstract'), 18000, 5) + '</details>'
    + '<div class="inline-form"><button type="submit">生成草稿</button><a href="/archive">返回已归档</a></div>'
    + '<p class="muted" role="status"></p></form>';
  let body = entry;
  if (preview && id) {
    const title = mode === 'ambiguous' ? '这些链接对应多个已有条目，请分开添加。'
      : mode === 'existing' ? '找到已有条目。确认后会补入来源并保留已有正文。'
      : mode === 'revision' ? '找到同一篇论文的旧版本。确认后会新建版本。' : '核对草稿后保存到已归档。';
    const sources = [...preview.sources.map(source => ({ url: source.url, label: String(source.payload.title || new URL(source.url).hostname) })),
      ...preview.research];
    const draft = preview.draft;
    const paper = draft.kind === 'paper';
    const keys: (keyof typeof draftFields)[] = paper
      ? ['reasonToRead', 'digest', 'authors', 'affiliations', 'authorBackground', 'problem', 'contributions', 'approach', 'results', 'abstractTranslation']
      : ['reasonToRead', 'digest'];
    const fields = '<label>标题<input name="title" required maxlength="240" value="' + esc(values.get('title') ?? draft.title) + '"></label>'
      + '<label>主题<select name="topicId">' + listTopics(db).map(topic =>
        '<option value="' + esc(topic.id) + '"' + ((values.get('topicId') ?? draft.topicId) === topic.id ? ' selected' : '') + '>'
        + esc(topic.label) + '</option>').join('') + '</select></label>'
      + keys.map(key => (key === 'abstractTranslation' && preview.abstract
        ? '<details><summary>查看原文摘要</summary><p lang="en">' + esc(preview.abstract) + '</p></details>' : '')
        + area(key, labels[key], values.get(key) ?? draft[key], draftFields[key], 3, key === 'digest')).join('');
    const confirmation = mode === 'ambiguous' || preview.matches[0]?.state === 'deleted' ? ''
      : '<form class="manual-archive-form" action="' + manualArchivePath + '" method="post" data-manual-confirm>'
        + hidden('action', 'confirm') + hidden('draftId', id) + hidden('kind', draft.kind)
        + (mode === 'existing' ? '' : fields)
        + (mode !== 'existing' && paper ? '<label class="inline-form"><input type="checkbox" name="allowGaps"'
          + (values.has('allowGaps') ? ' checked' : '') + '>允许带缺项归档，稍后补齐</label>' : '')
        + '<div class="inline-form"><button type="submit">' + (mode === 'existing' ? '确认归档并补入来源' : '确认归档') + '</button></div></form>';
    body = '<p>' + title + '</p>'
      + preview.matches.map(match => '<p><a href="/events/' + encodeURIComponent(match.eventId) + '">' + esc(match.title) + '</a></p>').join('')
      + (preview.matches[0]?.state === 'deleted' ? '<p class="status">已有条目曾被删除，请核对来源。</p>' : '')
      + (preview.warnings.length && mode !== 'existing' ? '<ul class="manual-archive-warnings"><li>'
        + preview.warnings.map(esc).join('</li><li>') + '</li></ul>' : '')
      + '<details class="manual-archive-sources"><summary>查看依据</summary><ul><li>'
      + sources.map(source => safeLink(source.url, source.label)).join('</li><li>') + '</li></ul></details>'
      + confirmation + '<details class="manual-archive-retry"><summary>修改链接或补充材料</summary>' + entry + '</details>';
  }
  return page('添加资讯', '<section class="card manual-archive-card">' + errorBlock + body + '</section>');
}
