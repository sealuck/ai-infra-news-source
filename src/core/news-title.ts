/** Strip legacy title metadata without rewriting the underlying evidence or archive snapshot. */
export function newsTitle(value: string, kind?: string): string {
  const original = value.trim();
  const paperPrefix = /^(?:(?:【\s*论文\s*】|\[\s*论文\s*\]|［\s*论文\s*］)\s*[:：｜|]?\s*|论文\s*[:：｜|]\s*)+/;
  const title = (kind === 'paper' ? original.replace(paperPrefix, '')
    : kind === undefined ? original.replace(/^论文\s*[｜|]\s*/, '') : original) || original;
  const parts = title.split(/\s*[｜|]\s*/);
  const metadata = /(?:\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|作者发帖|提交修订|首次提交|提交\s*v\d+)/;
  const start = parts.findIndex((part, index) => index > 0 && metadata.test(part));
  if (start < 0) return title;
  const organization = /大学|研究院|实验室|团队|University|Institute|Laboratory|College|\b(?:Red Hat|CertiK|NVIDIA|AMD|Google|Microsoft|Cornell)\b/i;
  const end = start > 1 && (organization.test(parts[start - 1]) || /^[A-Z]{2,10}$/.test(parts[start - 1])) ? start - 1 : start;
  return parts.slice(0, end).join('｜').trim() || title;
}
