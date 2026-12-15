import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { assistantClient } from '../src/web/workspace.js';

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

// Run the shipped client with a closed panel, without a browser, network or model.
function tab(localStorage = storage(), sessionStorage = storage()) {
  const window = new EventTarget();
  const origin = 'http://localhost';
  const action = origin + '/api/agent-search';
  const input = Object.assign(new EventTarget(), { value: '', focus() {} });
  const button = Object.assign(new EventTarget(), { setAttribute() {}, toggleAttribute() {} });
  const panel = Object.assign(new EventTarget(), {
    matches: () => false,
    querySelector: () => panel, querySelectorAll: () => [],
    style: { removeProperty() {}, setProperty() {} },
    getBoundingClientRect: () => ({ right: 600 }),
  });
  const form = Object.assign(new EventTarget(), {
    action, elements: { question: input }, closest: () => panel, querySelector: () => button,
  });
  const document = Object.assign(new EventTarget(), {
    querySelector: (key: string) => key === '[data-agent-search]' ? form : panel,
  });
  const requests: { url: string; requestId: string; pendingQuestion?: string }[] = [];
  let offline = true;
  async function fetch(url: string, options: { body?: string }) {
    if (offline) throw new Error('offline');
    if (options.body) requests.push({ url, ...JSON.parse(options.body) });
    return { ok: true, json: () => ({ requested: null }) };
  }
  runInNewContext(assistantClient, {
    window, document, location: { origin }, localStorage, sessionStorage, fetch,
    clearTimeout() {}, setTimeout() {}, URL, URLSearchParams, AbortSignal, crypto: { randomUUID },
  });
  return {
    input, form, button, window, requests, localStorage, sessionStorage,
    reconnect() { offline = false; window.dispatchEvent(new Event('online')); },
    type(value: string) { input.value = value; input.dispatchEvent(new Event('input')); },
  };
}

test('a canceled offline submission remains canceled on reconnect, including after navigation', async () => {
  for (const reload of [false, true]) {
    let page = tab();
    page.type('请查询这篇论文');
    page.form.dispatchEvent(new Event('submit'));
    await setImmediate();
    const key = 'ai-infra-assistant-pending';
    const { id } = JSON.parse(page.sessionStorage.getItem(key)!);
    page.button.dispatchEvent(new Event('click'));
    await setImmediate();
    if (reload) page = tab(page.localStorage, page.sessionStorage);
    page.reconnect();
    await setImmediate();
    assert.deepEqual(page.requests, [{ url: '/api/agent-search/stop', requestId: id, pendingQuestion: '请查询这篇论文' }]);
    assert.equal(page.sessionStorage.getItem(key), null);
  }
});

test('assistant drafts migrate once, survive navigation and cannot overwrite another tab', () => {
  const shared = storage();
  const key = 'ai-infra-assistant-draft';
  shared.setItem(key, '旧版草稿');
  const first = tab(shared);
  const second = tab(shared);
  assert.equal(first.input.value, '旧版草稿');
  assert.equal(second.input.value, '');
  first.type('第一份');
  second.type('第二份');
  first.window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: '第二份' }));
  assert.equal(first.input.value, '第一份');
  assert.equal(tab(shared, first.sessionStorage).input.value, '第一份');
  assert.equal(tab(shared, second.sessionStorage).input.value, '第二份');
});
