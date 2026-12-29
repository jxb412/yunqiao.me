import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parse as parseToml } from 'smol-toml';
import type { AuroraStore, Provider, ProviderModel } from './store/index.js';
import { configuredProviderKeys } from './providerCredentials.js';
import { nativeDirectParameters } from './agents/directConnection.js';
import { atomicWrite, patchToml, snapshotConfigText, tomlLineScanner } from './agents/configFiles.js';
import { applyContextDefaults, defaultAutoCompactTokenLimit, isValidContextWindow } from './modelContext.js';
import { nativeModelId, readNativeModelMetadata } from './agents/nativeModelMetadata.js';
import fallbackInstructions from '../../third_party/openai-codex/fallback-prompt.json';

export interface CodexInstance {
  id: string;
  name: string;
  providerId: string;
  keyId: string;
  model: string;
}
export type CodexInstanceDraft = Omit<CodexInstance, 'id'> & { id?: string };
export interface CodexInstanceProvider {
  id: string;
  name: string;
  models: string[];
  keys: { id: string; label: string }[];
}
export interface CodexInstanceList {
  instances: CodexInstance[];
  providers: CodexInstanceProvider[];
  warnings: string[];
}

type InstanceStore = Pick<AuroraStore, 'dir' | 'listProviders' | 'getSettings'>;
const instanceId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const providerAlias = 'yunqiao_instance';

function checkedId(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 36 || !instanceId.test(value)) throw new Error('实例 ID 无效');
  return value;
}

function field(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`请填写有效的${label}（最多 ${max} 个字符）`);
  }
  return value.trim();
}

function profileFrom(value: unknown, id: string): CodexInstance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('实例配置无效');
  const draft = value as Record<string, unknown>;
  return { id, name: field(draft.name, '实例名称', 100), providerId: field(draft.providerId, '供应商 ID', 256),
    keyId: field(draft.keyId, '密钥槽 ID', 256), model: field(draft.model, '模型 ID', 256) };
}

// Only the trusted store supplies the parent. Every descendant comes from a constant or a validated UUID.
function checkedDirectory(parent: string, name: string, create: boolean): string | undefined {
  const dir = path.join(parent, name);
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('独立实例目录必须是普通目录，不能是链接');
  return dir;
}

function readProfile(root: string, id: string): CodexInstance {
  const snapshot = snapshotConfigText(path.join(root, `${id}.json`));
  if (!snapshot.existed) throw new Error('实例不存在，请刷新后重新选择');
  let data;
  try { data = JSON.parse(snapshot.before); } catch { throw new Error('独立实例配置文件损坏'); }
  if (data?.id !== id) throw new Error('独立实例配置与文件名不匹配');
  return profileFrom(data, id);
}

function supportsDirect(provider: Provider, globalProxy: string): boolean {
  return provider.enabled && !provider.official && provider.format === 'openai-responses'
    && !provider.proxy?.trim() && !globalProxy.trim() && Object.keys(provider.headers ?? {}).length === 0;
}

function resolveSelection(store: InstanceStore, profile: CodexInstance) {
  const provider = store.listProviders().find(p => p.id === profile.providerId);
  if (!provider?.enabled || provider.official || provider.format !== 'openai-responses') {
    throw new Error('请选择已启用、支持 OpenAI Responses 直连的 API 供应商');
  }
  if (!supportsDirect(provider, store.getSettings().proxy)) throw new Error('独立实例直连不支持自定义请求头、供应商代理或云桥全局代理');
  const { baseUrl } = nativeDirectParameters(provider.baseUrl, provider.format);
  const matches = configuredProviderKeys(provider).filter(slot => slot.id === profile.keyId);
  if (matches.length !== 1) throw new Error('所选密钥槽已删除、停用、缺少密钥或 ID 不唯一，请重新选择');
  const key = matches[0].key.trim();
  if (/[\x00-\x1f\x7f]/.test(key)) throw new Error('所选 API Key 格式无效');
  const model = provider.models.find(entry => entry.id === profile.model) ?? { id: profile.model };
  return { name: provider.name, baseUrl, key, model: applyContextDefaults(model) };
}

/** Read only saved profile selections, without resolving credentials or opening an instance's home. */
export function listCodexInstanceProfiles(store: Pick<InstanceStore, 'dir'>): Pick<CodexInstanceList, 'instances' | 'warnings'> {
  const root = checkedDirectory(store.dir, 'codex-instances', false);
  const instances: CodexInstance[] = [], warnings: string[] = [];
  if (root) {
    for (const file of fs.readdirSync(root)) {
      const id = file.slice(0, -5);
      if (!file.endsWith('.json') || id.length !== 36 || !instanceId.test(id)) continue;
      try { instances.push(readProfile(root, id)); }
      catch { warnings.push(`无法读取实例 ${id}，请检查该实例的配置文件。`); }
    }
    instances.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  return { instances, warnings };
}

export function listCodexInstances(store: InstanceStore): CodexInstanceList {
  const { instances, warnings } = listCodexInstanceProfiles(store);
  const globalProxy = store.getSettings().proxy;
  const providers = store.listProviders().filter(p => supportsDirect(p, globalProxy)).flatMap(provider => {
    const keys = configuredProviderKeys(provider).map(({ id, label }) => ({ id, label }));
    return keys.length ? [{ id: provider.id, name: provider.name, keys, models: provider.models.map(model => model.id) }] : [];
  });
  return { instances, providers, warnings };
}

export function saveCodexInstance(store: InstanceStore, draft: CodexInstanceDraft): CodexInstance {
  const updating = draft?.id !== undefined;
  const profile = profileFrom(draft, updating ? checkedId(draft.id) : randomUUID());
  resolveSelection(store, profile);
  const root = checkedDirectory(store.dir, 'codex-instances', true)!;
  const file = path.join(root, `${profile.id}.json`);
  const snapshot = snapshotConfigText(file);
  if (updating !== snapshot.existed) throw new Error('实例已发生变化，请刷新后重试');
  atomicWrite(file, JSON.stringify(profile, null, 2) + '\n', { existed: snapshot.existed, content: snapshot.before });
  return profile;
}

/** Locate an existing instance without creating directories or changing its live configuration. */
export function codexInstanceIdentity(store: InstanceStore, value: string): { id: string; userDataDir: string } {
  const id = checkedId(value);
  const root = checkedDirectory(store.dir, 'codex-instances', false);
  if (!root) throw new Error('实例不存在，请刷新后重新选择');
  readProfile(root, id);
  const dir = checkedDirectory(root, id, false);
  if (dir) checkedDirectory(dir, 'desktop', false);
  return { id, userDataDir: path.join(root, id, 'desktop') };
}

// Keep the last generated window in the same atomic write as its TOML values.
// A user edit to either number gives the instance ownership of its context policy.
function withModelContext(text: string, nextWindow?: number): string {
  const current = parseToml(text);
  const scan = tomlLineScanner();
  const lines = text.split('\n');
  let priorWindow: number | undefined;
  for (const [index, line] of lines.entries()) {
    const { table, continues } = scan(line);
    if (table !== undefined) break;
    const marker = !continues && /^# YunQiao managed context window = (\d+)$/.exec(line);
    if (marker) { priorWindow = Number(marker[1]); lines.splice(index, 1); break; }
  }
  const withoutMarker = lines.join('\n');
  const window = current.model_context_window;
  const limit = current.model_auto_compact_token_limit;
  if ((window !== undefined && !isValidContextWindow(window)) || (limit !== undefined && !isValidContextWindow(limit))
    || (typeof window === 'number' && typeof limit === 'number' && limit > window)) throw new Error('实例上下文窗口和自动压缩阈值必须为正整数，且阈值不能大于窗口');
  const managed = priorWindow && window === priorWindow && limit === defaultAutoCompactTokenLimit(priorWindow);
  if (!managed && (window !== undefined || limit !== undefined)) return withoutMarker;
  const next = isValidContextWindow(nextWindow) ? nextWindow : null;
  const updated = patchToml(withoutMarker, '', { model_context_window: next, model_auto_compact_token_limit: defaultAutoCompactTokenLimit(next) ?? null });
  return next === null ? updated : `# YunQiao managed context window = ${next}\n${updated}`;
}

// Codex desktop picks a model from its model/list response for a new thread.
// A single unprefixed slug also preserves the exact model ID on direct Responses requests.
function instanceCatalog(codexHome: string, model: ProviderModel): string {
  const matches = (models: Record<string, any>[]) => models.filter(item => nativeModelId(item.slug) === nativeModelId(model.id));
  let candidates = matches(readNativeModelMetadata(codexHome));
  if (!candidates.length) candidates = matches(readNativeModelMetadata());
  const native = candidates.length === 1 ? candidates[0] : undefined;
  // Unknown models get Codex's upstream fallback prompt and text input only, unless the supplier
  // declares vision. Never copy another model's reasoning levels, context or paid tiers.
  const entry = native ?? {
    base_instructions: fallbackInstructions,
    shell_type: 'shell_command', support_verbosity: false, input_modalities: ['text'],
    truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [], supported_reasoning_levels: [],
  };
  const inputs = new Set<string>(entry.input_modalities ?? ['text']);
  if (model.capabilities?.vision === true) inputs.add('image');
  if (model.capabilities?.vision === false) inputs.delete('image');
  const window = model.contextWindow ?? entry.context_window;
  const metadata = { ...entry, slug: model.id, display_name: model.displayName || model.id,
    description: model.displayName || model.id, visibility: 'list', priority: 0, supported_in_api: true,
    prefer_websockets: false, input_modalities: [...inputs],
    ...(model.capabilities?.thinking === false || model.thinkingField === 'none' ? { default_reasoning_level: null, supported_reasoning_levels: [] } : {}),
    ...(isValidContextWindow(window) ? { context_window: window, max_context_window: window, auto_compact_token_limit: defaultAutoCompactTokenLimit(window) } : {}),
  };
  return JSON.stringify({ models: [metadata] }) + '\n';
}

/** Contains a credential. Main-process launch code only, never an IPC return value. */
export function prepareCodexInstance(store: InstanceStore, value: string) {
  const id = checkedId(value);
  const root = checkedDirectory(store.dir, 'codex-instances', false);
  if (!root) throw new Error('实例不存在，请刷新后重新选择');
  const profile = readProfile(root, id);
  const selection = resolveSelection(store, profile);
  const dir = checkedDirectory(root, id, true)!;
  const codexHome = checkedDirectory(dir, 'codex', true)!;
  const userDataDir = checkedDirectory(dir, 'desktop', true)!;
  const sqliteHome = checkedDirectory(codexHome, 'sqlite', true)!;
  const file = path.join(codexHome, 'config.toml');
  const snapshot = snapshotConfigText(file);
  const catalogText = instanceCatalog(codexHome, selection.model);
  const hash = createHash('sha256').update(catalogText).digest('hex');
  const catalogPath = path.join(codexHome, `yunqiao-model-${hash.slice(0, 24)}.json`);
  const settings = patchToml(snapshot.before, '', {
    model: profile.model, model_provider: providerAlias, model_catalog_json: catalogPath, sqlite_home: sqliteHome, profile: null,
    cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file',
  });
  const binding = JSON.stringify([id, profile.providerId, profile.keyId, selection.baseUrl]);
  const keyVariable = 'YUNQIAO_CODEX_INSTANCE_KEY_' + createHash('sha256').update(binding).digest('hex').slice(0, 24).toUpperCase();
  const transport = {
    name: selection.name, base_url: selection.baseUrl, wire_api: 'responses',
    env_key: selection.key ? keyVariable : null, requires_openai_auth: false, stream_idle_timeout_ms: 300000,
  };
  const config = withModelContext(patchToml(settings, `model_providers.${providerAlias}`, transport), selection.model.contextWindow);
  // A manually added auth command, query parameter or header could override the selected key.
  const table = (parseToml(config).model_providers as Record<string, Record<string, unknown>>)[providerAlias];
  if (Object.keys(table).some(key => !Object.hasOwn(transport, key))) {
    throw new Error('实例的云桥供应商表含有额外设置，请移除后再启动');
  }
  const catalog = snapshotConfigText(catalogPath);
  if (catalog.existed && catalog.before !== catalogText) throw new Error('实例模型目录已被修改，请检查后重新启动');
  if (!catalog.existed) atomicWrite(catalogPath, catalogText, { existed: false, content: '' });
  if (config !== snapshot.before) atomicWrite(file, config, { existed: snapshot.existed, content: snapshot.before });
  const env: Record<string, string> = { CODEX_HOME: codexHome, CODEX_SQLITE_HOME: sqliteHome };
  if (selection.key) env[keyVariable] = selection.key;
  return { id, codexHome, userDataDir, sqliteHome, env };
}
