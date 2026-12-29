import { parse } from 'smol-toml';
import { snapshotConfigText } from '../agents/configFiles.js';
import { readManagedGatewayModelCatalog } from '../agents/catalogStorage.js';
import { sameConfigPath } from '../clientPaths.js';
import { CODEX_STATE_IDS, codexConfigPath } from '../codex.js';
import { listCodexInstanceProfiles } from '../codexInstances.js';
import { compactionSettings } from '../gateway/compactionPolicy.js';
import { CODEX_COEXIST_BASE_PATH } from '../gateway/coexist.js';
import { parseCodexHistoryRoute } from '../gateway/historyRoute.js';
import type { AuroraStore } from './index.js';
import type { AgentState, Provider } from './types.js';

const active = (state: AgentState) => state.connected || state.pendingReapply;
const shared = (state: AgentState) => CODEX_STATE_IDS.some(id => id === state.id);
const emptyShell = (provider: Provider) => !provider.enabled && !provider.models.length && !provider.apiKeys.some(slot => slot.key.trim());
const changeCodex = '请在「客户端」中为 ChatGPT 桌面版或 Codex CLI 更换并应用配置，或手动恢复原配置，再删除供应商。';

function routedProvider(providers: Provider[], model: string): Provider | undefined {
  const slash = model.indexOf('/');
  if (slash < 1) return;
  const prefix = model.slice(0, slash), name = prefix.toLowerCase();
  const match = (p: Provider) => p.id === prefix || p.name.toLowerCase() === name || p.presetId?.toLowerCase() === name;
  // An upstream model may itself be named "openai/...". A disabled, empty
  // preset with that label is not evidence of a binding. Preserve exact IDs.
  return providers.find(p => p.enabled && match(p))
    ?? providers.find(p => p.id === prefix || (!emptyShell(p) && match(p)));
}

function usesHistoryRoute(table: unknown, id: string): boolean {
  return Object.values(table ?? {}).some(entry => {
    if (typeof entry?.base_url !== 'string') return false;
    try {
      const path = new URL(entry.base_url).pathname.replace(/\/+$/, '');
      return parseCodexHistoryRoute(path + '/responses')?.providerId === id;
    } catch { return false; }
  });
}

/** Inspect only the trusted shared config path. Never follow paths supplied by imported agent records. */
function checkCodex(store: AuroraStore, provider: Provider, states: AgentState[]): void {
  // Clearing stale aliases for one provider can leave another provider live
  // in the shared file. Check the file even if no active alias remains.
  const clients = states.filter(state => shared(state) && active(state));
  const bound = clients.filter(state => state.providerId === provider.id);
  const file = codexConfigPath();
  const empty = emptyShell(provider);
  if (!empty && bound.some(state => state.configPath && !sameConfigPath(file, state.configPath))) {
    throw new Error('Codex 配置位置已变化，请核对 CODEX_HOME 与原接入位置。' + changeCodex);
  }
  if (!empty && bound.some(state => state.pendingReapply && !state.connected)) {
    throw new Error('ChatGPT / Codex 仍有此供应商的待应用配置。' + changeCodex);
  }
  let root: any, profile: any;
  try {
    const snapshot = snapshotConfigText(file);
    if (!snapshot.existed && !empty && bound.some(state => !state.configPath)) throw new Error();
    root = parse(snapshot.before.replace(/^\uFEFF/, ''));
    profile = typeof root.profile === 'string' ? root.profiles?.[root.profile] : undefined;
    if (root.profile !== undefined && (!profile || typeof profile !== 'object' || Array.isArray(profile))) throw new Error();
  } catch {
    if (bound.length) throw new Error('无法核验 ChatGPT / Codex 共享配置，请检查 config.toml 格式、当前 profile 和读取权限后重试。');
    return;
  }
  const model = profile?.model ?? root.model;
  const transport = profile?.model_provider ?? root.model_provider;
  const catalog = profile?.model_catalog_json ?? root.model_catalog_json;
  if (usesHistoryRoute(root.model_providers, provider.id) || usesHistoryRoute(profile?.model_providers, provider.id)) {
    throw new Error('Codex 历史会话的兼容路由仍指向此供应商。' + changeCodex);
  }
  // Gateway/coexist writes <provider ID>/<upstream ID>. The stored state keeps
  // only the upstream ID, which may itself start with a vendor name and slash.
  const gateway = transport === 'yunqiao';
  const token = profile?.model_providers?.yunqiao?.experimental_bearer_token ?? root.model_providers?.yunqiao?.experimental_bearer_token;
  const ownGateway = gateway && typeof token === 'string' && !!token && token === store.settings.read().gatewayToken;
  // The CLI and both desktop aliases may still report an older direct
  // connection, even with the same model string. Prefer a proven gateway ID.
  const providers = store.listProviders();
  const target = ownGateway && typeof model === 'string' && providers.find(p => model.startsWith(p.id + '/') && model.length > p.id.length + 1);
  const direct = !target && typeof model === 'string' && clients.some(state => state.connected && state.mode === 'direct' && state.model === model);
  const route = !direct && typeof model === 'string' ? routedProvider(providers, model) : undefined;
  // A coexist endpoint needs at least one connected coexist record even after
  // an external change to its selected model. Never silently turn it off.
  const endpoint = profile?.openai_base_url ?? root.openai_base_url;
  const coexist = clients.filter(state => state.connected && state.mode === 'gateway' && state.authMode === 'coexist');
  const coexistEndpoint = (transport ?? 'openai') === 'openai' && typeof endpoint === 'string'
    && endpoint.replace(/\/+$/, '').endsWith(CODEX_COEXIST_BASE_PATH);
  const lastCoexist = coexistEndpoint && coexist.length > 0 && coexist.every(state => state.providerId === provider.id);
  // An unrelated native transport can use a slash in its upstream model ID.
  const explicit = (clients.length > 0 || gateway || coexistEndpoint) && !direct
    && typeof model === 'string' && model.startsWith(provider.id + '/');
  // Direct and gateway connections share the yunqiao transport name. With no
  // active record, a vendor prefix alone needs proof of the local gateway.
  const namedRoute = gateway && !explicit && route?.id === provider.id
    && (clients.length > 0 || ownGateway);
  const unresolved = !empty && bound.length > 0 && !direct && !route;
  const staleDirect = target && target.enabled && target.id !== provider.id;
  const gatewayBinding = gateway && (namedRoute || (!staleDirect && bound.some(state => state.mode === 'direct')) || unresolved
    || readManagedGatewayModelCatalog(catalog, store.dir)?.catalog.yunqiao.providerId === provider.id);
  if (explicit || lastCoexist || gatewayBinding) {
    throw new Error('ChatGPT 桌面版与 Codex CLI 的共享配置仍引用此供应商。' + changeCodex);
  }
}

/** Plan store metadata only. Client files, credentials, backup manifests and history remain untouched. */
export function planProviderDeletion(store: AuroraStore, provider: Provider, agents: Record<string, AgentState>) {
  const states = Object.values(agents), providers = store.listProviders();
  const references = states.filter(state => {
    if (shared(state) || !active(state)) return false;
    if (state.providerId === provider.id) return true;
    if (state.mode === 'direct') return false;
    const owner = providers.find(p => p.id === state.providerId);
    return [state.model, ...Object.values(state.modelMap ?? {})].some(model => model &&
      !owner?.models.some(m => m.id === model) && routedProvider(providers, model)?.id === provider.id);
  });
  if (references.length) throw new Error(`客户端 ${references.map(agent => agent.id).join('、')} 仍引用此供应商，请先更换或恢复客户端配置，再重试删除。`);
  checkCodex(store, provider, states);
  const instances = listCodexInstanceProfiles(store).instances.filter(profile => profile.providerId === provider.id);
  if (instances.length) throw new Error(`Codex 桌面实例「${instances.map(item => item.name).join('、')}」仍引用此供应商，请编辑实例并改用其他供应商。`);
  const policy = compactionSettings(store);
  if (policy.enabled && (policy.sourceId === provider.id || policy.targetId === provider.id)) {
    throw new Error('跨模型压缩正在使用此供应商，请更换对应模型或关闭跨模型压缩后重试。');
  }
  const next = { ...agents }, detachedAgentIds: string[] = [];
  let clearedSelection = false;
  for (const [id, record] of Object.entries(agents)) {
    const state = record.lastRelay?.providerId === provider.id ? { ...record, lastRelay: undefined } : record;
    if (state !== record) { next[id] = state; clearedSelection = true; }
    if (state.providerId !== provider.id) continue;
    const { providerId, model, modelMap, ...rest } = state;
    next[id] = { ...rest, connected: false, pendingReapply: false };
    detachedAgentIds.push(id);
  }
  return { next, detachedAgentIds, clearedSelection };
}
