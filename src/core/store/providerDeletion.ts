import { parse } from 'smol-toml';
import { parse as parseEnv } from 'dotenv';
import { getAdapter } from '../agents/adapters.js';
import { jsonObject, snapshotConfigText } from '../agents/configFiles.js';
import { readGeminiSettings } from '../agents/geminiSettings.js';
import { nativeDirectParameters } from '../agents/directConnection.js';
import { relayModelProvider } from '../agents/relayModel.js';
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
const changeCodex = '请在「客户端接入」为 ChatGPT 桌面版或 Codex CLI 切回官方账号、更换供应商或手动恢复原配置，再重试删除。';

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

// Reconcile the CLI files with the stored binding when configuration writes
// succeeded but saving the new connection record did not.
function cliReferences(store: AuroraStore, state: AgentState, provider: Provider): boolean | undefined {
  if ((state.id !== 'claude-code' && state.id !== 'gemini-cli') || !state.configPath) return;
  try {
    // Derive paths from the native adapter. Never open a path from an imported record.
    const [file, envFile] = getAdapter(state.id)!.configPaths();
    if (!sameConfigPath(file, state.configPath)) return;
    const snapshot = snapshotConfigText(file);
    if (!snapshot.existed) return;
    const detached = state.pendingReapply ? undefined : false;
    let base: unknown, token: unknown, apiVersion: string | undefined, models: unknown[];
    if (state.id === 'claude-code') {
      const config = jsonObject(file, snapshot);
      const env = config.env ?? {};
      if (config.apiKeyHelper || config.api_key_helper || typeof env !== 'object' || Array.isArray(env) || env.ANTHROPIC_API_KEY) return;
      base = env.ANTHROPIC_BASE_URL;
      token = env.ANTHROPIC_AUTH_TOKEN;
      models = [env.ANTHROPIC_MODEL, env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.CLAUDE_CODE_SUBAGENT_MODEL].filter(m => m !== undefined);
      if (!base && !token && !models.length) return detached;
    } else {
      const config = readGeminiSettings(snapshot.before) as { security?: { auth?: { selectedType?: string } }; model?: { name?: string } };
      const env = parseEnv(snapshotConfigText(envFile).before);
      base = env.GOOGLE_GEMINI_BASE_URL;
      token = env.GEMINI_API_KEY;
      apiVersion = env.GOOGLE_GENAI_API_VERSION;
      const auth = config.security?.auth?.selectedType;
      models = [config.model?.name, env.GEMINI_MODEL];
      if (auth === 'oauth-personal' && !base && !token && !env.GEMINI_MODEL) return detached;
      if (auth !== 'gemini-api-key') return;
    }
    if (typeof base !== 'string' || typeof token !== 'string' || !token.trim()) return;
    const providers = store.listProviders();
    if (token !== store.settings.read().gatewayToken) {
      // Direct models have no supplier prefix. Match the exact native endpoint,
      // SDK version and key together; neither a shared key nor a model proves ownership.
      const protocol = state.id === 'claude-code' ? 'anthropic' : 'gemini';
      const matches = providers.filter(p => {
        if (p.format !== protocol || !p.apiKeys.some(slot => slot.key === token)) return false;
        try {
          const native = nativeDirectParameters(p.baseUrl, protocol);
          return base === native.baseUrl && apiVersion === native.apiVersion;
        } catch { return false; }
      });
      if (matches.length !== 1) return;
      if (matches[0].id === provider.id) return true;
      return matches[0].enabled ? detached : undefined;
    }
    const url = new URL(base);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') return;
    const targets = models.map(model => relayModelProvider(providers, model) ?? (typeof model === 'string'
      ? providers.find(p => model.startsWith(p.id + '/') && model.length > p.id.length + 1) : undefined));
    if (targets.some(target => target?.id === provider.id)) return true;
    // Unrecognized names, stale imports and partial switches cannot prove detachment.
    if (targets.length && targets.every(target => target?.enabled)) return detached;
  } catch { /* Retain the stored binding when local evidence is incomplete. */ }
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
  const transportConfig = { ...root.model_providers?.yunqiao, ...profile?.model_providers?.yunqiao };
  const token = transportConfig.experimental_bearer_token;
  const ownGateway = gateway && typeof token === 'string' && !!token && token === store.settings.read().gatewayToken;
  // The CLI and both desktop aliases may still report an older direct
  // connection, even with the same model string. Prefer a proven gateway ID.
  const providers = store.listProviders();
  const target = ownGateway && typeof model === 'string' && providers.find(p => model.startsWith(p.id + '/') && model.length > p.id.length + 1);
  const directMatches = gateway && !ownGateway && transportConfig.name === '云桥 AI' && typeof token === 'string' && token.trim()
    ? providers.filter(p => {
      if (p.format !== 'openai-responses' || !p.apiKeys.some(slot => slot.key === token)) return false;
      try { return nativeDirectParameters(p.baseUrl, p.format).baseUrl === transportConfig.base_url; }
      catch { return false; }
    }) : [];
  const directTarget = directMatches.length === 1 ? directMatches[0] : undefined;
  const direct = !!directTarget || (!target && typeof model === 'string' && clients.some(state => state.connected && state.mode === 'direct' && state.model === model));
  const route = !direct && typeof model === 'string' ? routedProvider(providers, model) : undefined;
  // A coexist endpoint needs at least one connected coexist record even after
  // an external change to its selected model. Never silently turn it off.
  const endpoint = profile?.openai_base_url ?? root.openai_base_url;
  const coexist = clients.filter(state => state.connected && state.mode === 'gateway' && state.authMode === 'coexist');
  const coexistEndpoint = (transport ?? 'openai') === 'openai' && typeof endpoint === 'string'
    && endpoint.replace(/\/+$/, '').endsWith(CODEX_COEXIST_BASE_PATH);
  const lastCoexist = coexistEndpoint && coexist.length > 0 && coexist.every(state => state.providerId === provider.id);
  // An unrelated native transport can use a slash in its upstream model ID.
  const explicit = (gateway || coexistEndpoint) && !direct
    && typeof model === 'string' && model.startsWith(provider.id + '/');
  // Direct and gateway connections share the yunqiao transport name. With no
  // active record, a vendor prefix alone needs proof of the local gateway.
  const namedRoute = gateway && !explicit && route?.id === provider.id
    && (clients.length > 0 || ownGateway);
  const unresolved = !empty && bound.length > 0 && !direct && !route;
  const staleDirect = (target && target.enabled && target.id !== provider.id)
    || (directTarget?.enabled && directTarget.id !== provider.id);
  if (directTarget?.id === provider.id) throw new Error('Codex 直连配置仍引用此供应商。' + changeCodex);
  if (lastCoexist) throw new Error('ChatGPT / Codex 仍依赖这条官方账号共存配置，删除会中断共存连接。' + changeCodex);
  if (explicit || namedRoute) throw new Error('ChatGPT 桌面版与 Codex CLI 共享配置中选用的模型仍引用此供应商。' + changeCodex);
  if (!gateway) return;
  if (readManagedGatewayModelCatalog(catalog, store.dir)?.catalog.yunqiao.providerId === provider.id)
    throw new Error('Codex 当前的模型目录仍引用此供应商。' + changeCodex);
  if (!staleDirect && bound.some(state => state.mode === 'direct'))
    throw new Error('Codex 还有此供应商的直连记录，无法确认已切换到其他供应商。' + changeCodex);
  if (unresolved) throw new Error('无法从 Codex 当前模型确认已解除此供应商的连接。' + changeCodex);
}

/** Plan store metadata only. Client files, credentials, backup manifests and history remain untouched. */
export function planProviderDeletion(store: AuroraStore, provider: Provider, agents: Record<string, AgentState>) {
  const states = Object.values(agents), providers = store.listProviders();
  const references = states.filter(state => {
    if (shared(state)) return false;
    const live = cliReferences(store, state, provider);
    if (live !== undefined) return live;
    if (!active(state)) return false;
    if (state.providerId === provider.id) return true;
    if (state.mode === 'direct') return false;
    const owner = providers.find(p => p.id === state.providerId);
    return [state.model, ...Object.values(state.modelMap ?? {})].some(model => model &&
      !owner?.models.some(m => m.id === model) && routedProvider(providers, model)?.id === provider.id);
  });
  if (references.length) {
    const names = references.map(agent => getAdapter(agent.id)?.name || agent.id);
    const hint = references.some(a => a.id === 'gemini-cli') ? '请同时检查 Gemini CLI 的 settings.json 与 .env。' : '';
    const roles = references.some(a => a.id === 'claude-code') ? '请核对 Claude Code 的默认模型和各角色模型。' : '';
    throw new Error(`客户端 ${names.join('、')} 仍引用此供应商，请先更换或恢复客户端配置，再重试删除。${roles}${hint}`);
  }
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
