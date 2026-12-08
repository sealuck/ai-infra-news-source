import assert from 'node:assert/strict';

export const trackingCategories = new Map([
  ['compiler', '编译器'], ['inference', '推理引擎'], ['kernel', '算子与内核'],
  ['framework', '框架与运行时'],
]);
export const maxTrackingCategories = 12;

export function submittedCategories(form: URLSearchParams) {
  const labels = new Map([...trackingCategories].map(([key, label]) => [label, key]));
  const entries = [...form.getAll('category'), ...(form.get('customCategory') ?? '').split(/[,，\n]/)]
    .map(value => value.normalize('NFKC').trim()).filter(value => value && value !== 'other' && value !== '其他')
    .map(value => labels.get(value) ?? value);
  const categories = [...new Map(entries.map(value => [value.toLowerCase(), value])).values()];
  assert(categories.length <= maxTrackingCategories && categories.every(value => value.length <= 24 && !/[\u0000-\u001f]/.test(value)),
    '最多选择 ' + maxTrackingCategories + ' 个类别，每个类别最多 24 个字。');
  return categories;
}
