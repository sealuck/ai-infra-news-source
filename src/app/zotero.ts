import assert from 'node:assert/strict';
import { hash, parseJson } from '../core/json.js';
import { paperMetadata, type PaperMetadata } from '../core/paper.js';
import { transaction } from '../db/connection.js';
import type { DatabaseSync } from 'node:sqlite';

const base = 'http://127.0.0.1:23119';
const itemsPath = '/api/users/0/items';

function request(path: string, options: RequestInit = {}, timeout = 4500) {
  return fetch(base + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeout) });
}

async function probe() {
  try {
    const response = await request(itemsPath + '?limit=1', {}, 2500);
    const serverId = response.headers.get('Zotero-Server-ID');
    await response.body?.cancel();
    if (response.status === 403) return { status: 'disabled' as const, message: 'Zotero 本地 API 未启用，请检查 Zotero 的高级设置。' };
    if (response.ok && serverId) return { status: 'ready' as const, serverId, message: '本机 Zotero 已连接。' };
    return { status: 'unsupported' as const, message: '本机 Zotero 未提供可写的 Local API（需要 Zotero 10 或更高版本）。' };
  } catch {
    return { status: 'offline' as const, message: '本机 Zotero 暂不可连接。请打开 Zotero 后刷新。' };
  }
}

function exportRow(db: DatabaseSync, eventId: string, serverId: string) {
  return db.prepare('SELECT state, item_key, updated_at_utc, message FROM zotero_export WHERE event_id = ? AND server_id = ?')
    .get(eventId, serverId);
}

export async function zoteroStatus(db: DatabaseSync, eventId: string) {
  const result = await probe();
  if (result.status !== 'ready') return result;
  const row = exportRow(db, eventId, result.serverId);
  return { status: result.status, message: result.message, state: row?.state ?? null,
    itemKey: row?.item_key ?? null, lastMessage: row?.message ?? null };
}

function archivedPaper(db: DatabaseSync, eventId: string): PaperMetadata {
  const row = db.prepare(
    'SELECT r.id AS revision_id, a.snapshot_json FROM archive_entry a JOIN review_item i ON i.id = a.review_item_id ' +
    "JOIN event_revision r ON r.id = i.revision_id WHERE r.event_id = ? AND i.state = 'archived' ORDER BY a.archived_at_utc DESC, a.review_item_id LIMIT 1",
  ).get(eventId);
  assert(row, '请先确认归档，再保存到 Zotero。');
  const snapshot = parseJson(String(row.snapshot_json)) as { bibliography?: PaperMetadata };
  const paper = snapshot.bibliography ?? paperMetadata(db, eventId, String(row.revision_id));
  assert(paper, '该归档缺少 arXiv 引用信息。');
  return paper;
}

function setState(db: DatabaseSync, eventId: string, serverId: string, state: string, message: string | null, itemKey: string | null = null) {
  db.prepare(
    'INSERT INTO zotero_export VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_id, server_id) DO UPDATE SET ' +
    'state = excluded.state, item_key = excluded.item_key, updated_at_utc = excluded.updated_at_utc, message = excluded.message',
  ).run(eventId, serverId, state, itemKey, new Date().toISOString(), message);
}

function stableId(url: string | undefined) {
  return /^(?:https?:\/\/)?(?:www\.)?arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?(?:[?#].*)?$/i.exec(url ?? '')?.[1];
}

type ZoteroItem = { key?: string; data?: { key?: string; archiveID?: string; url?: string; DOI?: string } };
async function existingItem(paper: PaperMetadata, serverId: string) {
  const options = { headers: { 'Zotero-Server-ID': serverId } };
  const tag = 'arXiv:' + paper.id;
  for (const params of [new URLSearchParams({ tag, limit: '50' }), new URLSearchParams({ q: paper.title, limit: '50' })]) {
    const response = await request(itemsPath + '?' + params.toString(), options);
    assert(response.ok && response.headers.get('Zotero-Server-ID') === serverId, 'Zotero 查重失败。');
    const items = await response.json() as ZoteroItem[];
    const match = items.find(({ data }) => data && (
      new RegExp('^(?:arxiv:)?' + paper.id.replace('.', '\\.') + '(?:v[0-9]+)?$', 'i').test(data.archiveID ?? '')
      || stableId(data.url) === paper.id || (paper.doi && data.DOI?.toLowerCase() === paper.doi.toLowerCase())));
    if (match) {
      const key = match.key ?? match.data?.key;
      assert(key, '已有 Zotero 条目缺少标识。');
      return key;
    }
  }
  return null;
}

function preprint(paper: PaperMetadata) {
  return {
    itemType: 'preprint', title: paper.title, creators: paper.creators, abstractNote: paper.abstract,
    repository: 'arXiv', archiveID: 'arXiv:' + paper.id, url: paper.url,
    date: paper.date ?? '', DOI: paper.doi ?? '', tags: [{ tag: 'AI Infra' }, { tag: 'arXiv:' + paper.id }],
    collections: [], relations: {},
  };
}

export async function saveToZotero(db: DatabaseSync, eventId: string) {
  const paper = archivedPaper(db, eventId);
  const connection = await probe();
  assert(connection.status === 'ready', connection.message);
  const serverId = connection.serverId;

  const mode = transaction(db, () => {
    const entry = exportRow(db, eventId, serverId);
    if (entry?.state === 'saved') return { kind: 'saved' as const, itemKey: String(entry.item_key) };
    if (entry?.state === 'authorizing' && Date.now() - Date.parse(String(entry.updated_at_utc)) < 65_000) {
      throw new Error('正在等待 Zotero 授权，请在 Zotero 窗口确认。');
    }
    if (entry?.state === 'writing' || entry?.state === 'uncertain') return { kind: 'lookup' as const };
    setState(db, eventId, serverId, 'authorizing', null);
    return { kind: 'new' as const };
  });
  if (mode.kind === 'saved') return { status: 'saved', itemKey: mode.itemKey, reused: true };
  const saved = (itemKey: string, reused: boolean) => {
    setState(db, eventId, serverId, 'saved', null, itemKey);
    return { status: 'saved', itemKey, reused };
  };

  let mayHaveWritten = mode.kind === 'lookup';
  try {
    const match = await existingItem(paper, serverId);
    if (match) return saved(match, true);
    if (mode.kind === 'lookup') throw new Error('上次 Zotero 写入结果待核实，请先在 Zotero 中检查该条目。');

    const initialHeaders = { 'Content-Type': 'application/json', 'Zotero-Server-ID': serverId };
    const auth = await request('/api/local/authorize', {
      method: 'POST', headers: initialHeaders, body: JSON.stringify({ appName: 'AI Infra 日报' }),
    }, 55_000);
    assert(auth.ok, auth.status === 403 ? 'Zotero 写入未获授权。' : 'Zotero 授权失败（' + auth.status + '）。');
    const credentials = await auth.json() as { key?: string };
    assert(typeof credentials.key === 'string' && credentials.key.length === 32, 'Zotero 未返回可用授权。');

    setState(db, eventId, serverId, 'writing', null);
    mayHaveWritten = true;
    const response = await request(itemsPath, {
      method: 'POST',
      headers: { ...initialHeaders, 'Zotero-API-Key': credentials.key, 'Zotero-API-Version': '3',
        'Zotero-Write-Token': hash([serverId, eventId]).slice(0, 32) },
      body: JSON.stringify([preprint(paper)]),
    });
    if (!response.ok) {
      mayHaveWritten = response.status === 412 || response.status >= 500;
      throw new Error('Zotero 保存失败（' + response.status + '）。');
    }
    const result = await response.json() as { success?: Record<string, string>; successful?: Record<string, { key?: string }>; failed?: Record<string, unknown> };
    const itemKey = result.success?.['0'] ?? result.successful?.['0']?.key;
    if (!itemKey) {
      if (result.failed?.['0']) mayHaveWritten = false;
      throw new Error('Zotero 未确认保存该条目。');
    }
    return saved(itemKey, false);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Zotero 请求失败';
    // A concurrent lookup may already have reconciled a write whose response was lost.
    if (exportRow(db, eventId, serverId)?.state !== 'saved') {
      setState(db, eventId, serverId, mayHaveWritten ? 'uncertain' : 'failed', message);
    }
    throw new Error(message);
  }
}
