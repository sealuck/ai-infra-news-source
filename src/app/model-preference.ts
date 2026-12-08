import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export const modelProviders = ['codex', 'deepseek', 'openai-compatible'] as const;
type ModelProvider = typeof modelProviders[number];
type ModelPreference = { provider: ModelProvider; model: string; baseUrl: string; apiKey: string; jsonMode: string };
type ModelSettings = ModelPreference & { profiles?: ModelPreference[] };
type Database = string | DatabaseSync;

export function llmBackend(env: NodeJS.ProcessEnv = process.env) {
  const backend = env.AI_NEWS_LLM_PROVIDER?.trim() ||
    (env.AI_NEWS_LLM_MODEL?.trim() || env.AI_NEWS_LLM_BASE_URL?.trim() ? 'openai-compatible' : 'codex');
  assert(modelProviders.some(provider => provider === backend),
    'AI_NEWS_LLM_PROVIDER must be codex, deepseek, or openai-compatible');
  return backend as ModelProvider;
}

function preferencePath(db: Database) {
  const path = typeof db === 'string' ? db : db.location();
  return path && path !== ':memory:' ? path + '.model-settings.json' : null;
}

function readPreference(db: Database): ModelSettings | undefined {
  const path = preferencePath(db);
  if (!path) return;
  try { return JSON.parse(readFileSync(path, 'utf8')) as ModelSettings; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取本机模型配置。');
    return undefined;
  }
}

function preferenceEnvironment(value: ModelPreference) {
  return { ...process.env, AI_NEWS_LLM_PROVIDER: value.provider, AI_NEWS_LLM_MODEL: value.model,
    AI_NEWS_LLM_BASE_URL: value.baseUrl, AI_NEWS_LLM_API_KEY: value.apiKey,
    AI_NEWS_LLM_JSON_MODE: value.jsonMode, AI_NEWS_LLM_API_KEY_ENV: undefined, DEEPSEEK_API_KEY: undefined };
}

export function modelEnvironment(db: Database) {
  const saved = readPreference(db);
  return saved ? preferenceEnvironment(saved) : process.env;
}

function modelBase(value: string | null | undefined) {
  const trimmed = value?.trim().replace(/\/+$/, '') ?? '';
  const url = URL.parse(trimmed);
  return url ? url.href.replace(/\/+$/, '') : trimmed;
}

function sameModelEndpoint(a: Pick<ModelPreference, 'provider' | 'baseUrl'>, b: Pick<ModelPreference, 'provider' | 'baseUrl'>) {
  return a.provider === b.provider && modelBase(a.baseUrl) === modelBase(b.baseUrl);
}

function savedProfiles(saved: ModelSettings | undefined): ModelPreference[] {
  if (!saved) return [];
  const { profiles = [], ...active } = saved;
  return [active, ...profiles];
}

function configuredProfiles(db: Database): ModelPreference[] {
  const profiles = savedProfiles(readPreference(db));
  const env = process.env;
  const provider = llmBackend(env);
  if (provider === 'codex') return profiles;
  const baseUrl = provider === 'openai-compatible' ? modelBase(env.AI_NEWS_LLM_BASE_URL) : '';
  const apiKey = env.AI_NEWS_LLM_API_KEY_ENV?.trim() ? env[env.AI_NEWS_LLM_API_KEY_ENV.trim()]?.trim()
    : provider === 'deepseek' ? env.DEEPSEEK_API_KEY?.trim() || env.AI_NEWS_LLM_API_KEY?.trim() : env.AI_NEWS_LLM_API_KEY?.trim();
  const configured = { provider, baseUrl, apiKey: apiKey ?? '', model: env.AI_NEWS_LLM_MODEL?.trim() ?? '',
    jsonMode: env.AI_NEWS_LLM_JSON_MODE === 'prompt' ? 'prompt' : 'object' };
  if (!profiles.some(profile => sameModelEndpoint(profile, configured))) profiles.push(configured);
  return profiles;
}

export function rememberedModelProfiles(db: Database) {
  return configuredProfiles(db).flatMap(({ provider, model, baseUrl, jsonMode, apiKey }) => {
    if (provider === 'codex') return [];
    const url = URL.parse(baseUrl);
    if (baseUrl && (!url || url.username || url.password || url.search || url.hash)) return [];
    return [{ provider, model, baseUrl: modelBase(baseUrl), jsonMode, hasKey: Boolean(apiKey) }];
  });
}

export function prepareModelPreference(db: Database, form: URLSearchParams) {
  const provider = modelProviders.find(candidate => candidate === form.get('provider'));
  assert(provider, '请选择模型供应商。');
  const model = provider === 'codex' ? '' : form.get('model')?.trim() ?? '';
  const baseUrl = provider === 'openai-compatible' ? modelBase(form.get('baseUrl')) : '';
  const jsonMode = provider !== 'codex' && form.get('jsonMode') === 'prompt' ? 'prompt' : 'object';
  const saved = provider === 'codex' ? undefined : configuredProfiles(db).find(profile => sameModelEndpoint(profile, { provider, baseUrl }));
  const apiKey = provider === 'codex' ? '' : form.get('apiKey')?.trim() || saved?.apiKey || '';
  assert(model.length <= 200 && baseUrl.length <= 500 && apiKey.length <= 4096 && !/[\r\n]/.test(apiKey), '请检查模型配置字段的长度和格式。');
  const value = { provider, model, baseUrl, apiKey, jsonMode };
  return { value, env: preferenceEnvironment(value) };
}

export function saveModelPreference(db: Database, value: ModelPreference) {
  const path = preferencePath(db);
  assert(path, '此数据库不支持保存本机模型配置。');
  const profiles = savedProfiles(readPreference(db)).filter(profile => profile.provider !== 'codex' && !sameModelEndpoint(profile, value));
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify({ ...value, profiles }) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
