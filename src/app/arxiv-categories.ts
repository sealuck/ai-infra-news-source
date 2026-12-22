import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readJson } from '../core/json.js';
import { root } from '../db/connection.js';

// The complete subject catalog is from https://arxiv.org/category_taxonomy.
const officialNames = readJson(join(root, 'config', 'arxiv-category-taxonomy.json')) as Record<string, string>;
const translatedNames = new Map([
  ['cs.PL', '程序语言'], ['cs.DC', '分布式与并行计算'], ['cs.AR', '硬件架构'], ['cs.PF', '性能'],
  ['cs.AI', '人工智能'], ['cs.LG', '机器学习'], ['cs.SE', '软件工程'], ['cs.CR', '密码学与安全'],
  ['cs.CL', '计算语言学'], ['cs.CV', '计算机视觉'], ['cs.DS', '数据结构与算法'], ['cs.LO', '计算机科学中的逻辑'],
  ['cs.NI', '网络'], ['cs.DB', '数据库'], ['cs.OS', '操作系统'], ['cs.MS', '数学软件'],
  ['cs.RO', '机器人'], ['stat.ML', '机器学习（统计）'], ['eess.SP', '信号处理'],
]);

const aliases = new Map([
  ['cs.NA', 'math.NA'], ['cs.SY', 'eess.SY'], ['math.IT', 'cs.IT'],
  ['math.MP', 'math-ph'], ['q-fin.EC', 'econ.GN'], ['stat.TH', 'math.ST'],
]);

const canonicalCodes = new Map(Object.keys(officialNames).map(code => [code.toLowerCase(), aliases.get(code) ?? code]));
export const arxivCategoryNames = new Map(Object.entries(officialNames).filter(([code]) => !aliases.has(code))
  .map(([code, name]) => [code, translatedNames.get(code) ?? name]));

export function canonicalArxivCategory(value: string) {
  return canonicalCodes.get(value.trim().toLowerCase());
}

export function validArxivCategory(value: string) {
  return /^(?:[a-z][a-z-]*\.[A-Za-z-]+|[a-z][a-z]+-[a-z][a-z-]+)$/.test(value) && value.length <= 30;
}

export function manualArxivCategories(db?: DatabaseSync): string[] {
  const row = db?.prepare('SELECT arxiv_categories_json FROM collection_setup WHERE id = 1').get();
  return row ? JSON.parse(String(row.arxiv_categories_json)) as string[]
    : (readJson(join(root, 'config', 'queries.json')) as { arxivCategories: string[] }).arxivCategories;
}
