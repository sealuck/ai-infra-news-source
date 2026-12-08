import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folded, searchScore } from '../src/core/search.js';

test('search matches mixed Chinese and Latin text across optional spaces', () => {
  const title = 'AscendLLM 用长程开发轨迹训练昇腾算子模型';
  assert.equal(searchScore('AscendLLM用长程开发轨迹训练昇腾算子模型', title, ''), 5);
  assert.equal(searchScore('AscendLLM 用长程开发轨迹训练昇腾算子模型', title.replace(' ', ''), ''), 10);
  assert.equal(searchScore('基于LLVM的寄存器分配', '基于 LLVM 的寄存器分配', ''), 5);
  assert.equal(searchScore('支持32位向量', '新内核', '支持 32 位向量操作。'), 3);
  assert.equal(searchScore('AscendLLM用昇腾算子模型', 'AscendLLM 支持昇腾算子模型', ''), -1);
});

test('search keeps word and identifier boundaries within Latin text', () => {
  assert.equal(searchScore('LLVMIR优化', 'LLVM IR 优化', ''), -1);
  assert.equal(searchScore('LLVM IR', 'LLVM 提供 IR 优化', ''), 10);
  assert.equal(folded('AscendLLM 用长程开发轨迹'), 'ascendllm 用长程开发轨迹');
});
