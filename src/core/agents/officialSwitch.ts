import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseEnv } from 'dotenv';
import { parse as parseToml } from 'smol-toml';
import { applyEdits, modify, parse as parseJsonc, parseTree, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import type { AuroraStore } from '../store/index.js';
import type { AgentId, AgentState } from '../store/types.js';
import { CODEX_STATE_IDS } from '../codex.js';
import { CODEX_COEXIST_BASE_PATH, CODEX_OFFICIAL_MODEL_PREFIX } from '../gateway/coexist.js';
import { CLAUDE_DESKTOP_PROFILE } from '../claudeDesktopPaths.js';
import { sameConfigPath } from '../clientPaths.js';
import { detectReset, getAdapter } from './adapters.js';
import { applyPlan, digest, managedPlanSnapshot, matchesInstalledFile, jsonObject, patchToml, plannedJson, snapshotConfigText, PartialConfigApplyError, type PlannedFile } from './configFiles.js';
import { nativeDirectParameters } from './directConnection.js';
import { relayModelProvider } from './relayModel.js';
import { detachManagedHistoryProviders } from './historyProviders.js';
import { isGatewayCatalogPath } from './catalogStorage.js';

type File = ReturnType<typeof snapshotConfigText>;
type Context = { store: AuroraStore; state?: AgentState; unchanged: boolean; contextNotice?: string };
export interface OfficialSwitchResult {
  ok: boolean; message: string; needsSwitch?: boolean; revision?: string; files?: string[];
  backup?: string; configApplied?: boolean; partialConfig?: boolean; appliedFiles?: string[]; failedFile?: string;
}
class SwitchIssue extends Error {}
const unsupported = (what: string): never => {
  throw new SwitchIssue(what + '并非可核验的云桥中转配置。请先在原客户端检查该设置，云桥未修改文件。');
};
function localEndpoint(value: unknown, pathname: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash && url.pathname.replace(/\/$/, '') === pathname;
  } catch { return false; }
}

/** Proof for clients whose settings have no provider namespace. A stale state by itself is insufficient. */
function managedEndpoint(ctx: Context, protocol: string, base: unknown, token: unknown, model: unknown, matchedRole = false): boolean {
  if (typeof base !== 'string' || typeof token !== 'string') return false;
  const { store, state } = ctx;
  const gateway = localEndpoint(base, protocol === 'openai-chat' || protocol === 'openai-responses' ? '/v1' : '');
  if (gateway && token && token === store.settings.read().gatewayToken && (matchedRole || (typeof model === 'string' && model.includes('/')))) return true;
  if (!state?.providerId || !state.model) return false;
  if (state.mode === 'direct') {
    if (model !== state.model && !matchedRole) return false;
    if (ctx.unchanged) return true;
    const provider = store.getProvider(state.providerId);
    return !!provider && provider.apiKeys.some(slot => slot.key === token)
      && base === nativeDirectParameters(provider.baseUrl, protocol).baseUrl;
  }
  return gateway && ctx.unchanged && model === state.providerId + '/' + state.model;
}

// An API model can pin the two root limits, while a catalog can remove them.
// Only reconcile those fields against an intact backup and verified installation.
function codexLimits(file: File, ctx: Context, current: Record<string, unknown>): Record<string, number | null> {
  const keys = ['model_context_window', 'model_auto_compact_token_limit'];
  try {
    if (ctx.state?.backupPath) {
      const plan = managedPlanSnapshot('codex-cli', ctx.state.backupPath, [file.path]);
      if (plan.files.length === 1 && plan.files[0].before === file.before) {
        const prior = parseToml((plan.files[0].original ?? '').replace(/^\uFEFF/, ''));
        const changes: Record<string, number | null> = {};
        for (const key of keys) {
          const value = prior[key];
          if (value === current[key]) continue;
          if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) continue;
          changes[key] = value ?? null;
        }
        if (Object.keys(changes).length) ctx.contextNotice = '上下文窗口和压缩阈值将采用接入前的设置。';
        return changes;
      }
    }
  } catch { /* Missing backup or edited file: allow the account switch and keep the current limits. */ }
  if (keys.some(key => current[key] !== undefined)) ctx.contextNotice = '未核实原始上下文设置，将保留现有窗口和压缩阈值，请手动核对。';
  return {};
}

function codex(file: File, ctx: Context): PlannedFile[] {
  if (!file.existed) return [];
  const original: any = parseToml(file.before.replace(/^\uFEFF/, ''));
  const profileName = original.profile;
  const layers = [{ section: '', data: original }];
  if (typeof profileName === 'string') {
    const data = original.profiles?.[profileName];
    if (!data || typeof data !== 'object') throw new SwitchIssue('无法找到当前 Codex profile，请核对配置后重试。');
    layers.push({ section: 'profiles.' + JSON.stringify(profileName), data });
  }
  const coexist = layers.some(({ data }) => localEndpoint(data.openai_base_url, CODEX_COEXIST_BASE_PATH));
  const activeProvider = layers.at(-1)!.data.model_provider ?? original.model_provider ?? 'openai';
  if (activeProvider !== 'openai' && activeProvider !== 'yunqiao') unsupported('Codex 当前供应商');
  const transport = original.model_providers?.yunqiao;
  const routed = (model: unknown) => {
    if (typeof model !== 'string') return false;
    if ((coexist || ctx.state?.authMode === 'coexist') && model.includes('/')) {
      if (model.startsWith(CODEX_OFFICIAL_MODEL_PREFIX) || ctx.store.getProvider(model.split('/')[0])) return true;
    }
    if (ctx.state?.mode === 'direct') return model === ctx.state.model && transport?.name === '云桥 AI'
      && managedEndpoint(ctx, 'openai-responses', transport.base_url, transport.experimental_bearer_token, model);
    return !!ctx.state?.providerId && model.startsWith(ctx.state.providerId + '/');
  };
  const managedCatalog = (file: unknown) => typeof file === 'string' && (isGatewayCatalogPath(file, ctx.store.dir)
    || sameConfigPath(file, path.join(ctx.store.dir, 'codex-model-catalog.json')));
  for (const { data } of layers) {
    if (data.forced_login_method === 'api') throw new SwitchIssue('Codex 已限定 API 登录。请先在原客户端检查 forced_login_method 或组织策略。');
    if (data.openai_base_url && !localEndpoint(data.openai_base_url, CODEX_COEXIST_BASE_PATH)) unsupported('Codex 的 openai_base_url');
    if (Object.keys(data.model_providers?.openai ?? {}).some(key => key !== 'name')) unsupported('Codex 内置 openai 供应商覆盖');
    if (data.model_provider === 'yunqiao' && !ctx.unchanged
      && (data.model_providers?.yunqiao?.name ?? original.model_providers?.yunqiao?.name) !== '云桥 AI') unsupported('Codex 当前供应商');
  }
  // Only verified, unedited history blocks belong to the gateway. No native session or auth files are touched.
  const detached = detachManagedHistoryProviders(file.before);
  let after = detached.text;
  for (const { section, data } of layers) {
    const remove: Record<string, number | null> = {};
    const provider = data.model_provider ?? original.model_provider;
    // A newly selected native profile may share the root coexist endpoint but have its own model.
    const routedModel = provider === 'yunqiao' || routed(data.model);
    if (data.model_provider === 'yunqiao' || (coexist && data.model_provider === 'openai' && routedModel)) remove.model_provider = null;
    if (data.model !== undefined && routedModel) remove.model = null;
    if (localEndpoint(data.openai_base_url, CODEX_COEXIST_BASE_PATH)) remove.openai_base_url = null;
    if (managedCatalog(data.model_catalog_json)) remove.model_catalog_json = null;
    if (!section && Object.keys(remove).length) Object.assign(remove, codexLimits(file, ctx, data));
    if (Object.keys(remove).length) after = patchToml(after, section, remove);
  }
  if (after === file.before) return [];
  const parsed: any = parseToml(after.replace(/^\uFEFF/, ''));
  const active = parsed.profiles?.[parsed.profile];
  if ((active?.model_provider ?? parsed.model_provider ?? 'openai') !== 'openai' || active?.openai_base_url || parsed.openai_base_url
    || routed(active?.model ?? parsed.model) || managedCatalog(active?.model_catalog_json ?? parsed.model_catalog_json)) {
    throw new SwitchIssue('当前 TOML 里存在其他路由覆盖，请先核对 Codex 配置。');
  }
  return [{ ...file, after }];
}

function claudeCode(file: File, ctx: Context): PlannedFile[] {
  const settings = jsonObject(file.path, file), env = settings.env ?? {};
  if (settings.apiKeyHelper || settings.api_key_helper || settings.forceLoginMethod === 'console' ||
    ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(k => ['1', 'true'].includes(String(env[k]).toLowerCase()))) {
    throw new SwitchIssue('Claude Code 配置了其他登录策略、密钥助手或云平台认证，请先在客户端核对。');
  }
  if (env.ANTHROPIC_API_KEY) unsupported('Claude Code 环境中的 API 密钥');
  const { state } = ctx;
  const hasEndpoint = !!(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_AUTH_TOKEN);
  const models = ['', 'opus', 'sonnet', 'haiku'].map(role => {
    const key = role ? 'ANTHROPIC_DEFAULT_' + role.toUpperCase() + '_MODEL' : 'ANTHROPIC_MODEL';
    const model = state?.modelMap?.[role] || state?.model;
    const expected = state?.mode === 'direct' ? model : state?.providerId && model && state.providerId + '/' + model;
    return { key, matches: !!expected && env[key] === expected };
  });
  // A user may have changed the primary selection or already removed both endpoint fields.
  // Without an endpoint a bare primary model alone is not proof of a direct connection.
  const matchedRole = models.slice(1).some(m => m.matches);
  if (!hasEndpoint && !matchedRole && (state?.mode === 'direct' || !models[0].matches)) return [];
  if (hasEndpoint && !managedEndpoint(ctx, 'anthropic', env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN,
    env.ANTHROPIC_MODEL, matchedRole)) unsupported('Claude Code 接口');
  const gateway = localEndpoint(env.ANTHROPIC_BASE_URL, '') && env.ANTHROPIC_AUTH_TOKEN === ctx.store.settings.read().gatewayToken;
  const prefix = gateway && state?.providerId;
  const routed = (value: unknown) => gateway && typeof value === 'string'
    && ((prefix && value.startsWith(prefix + '/')) || !!relayModelProvider(ctx.store.listProviders(), value));
  for (const { key, matches } of models) {
    if (matches || ctx.unchanged || routed(env[key])) delete env[key];
  }
  if (routed(env.CLAUDE_CODE_SUBAGENT_MODEL)) delete env.CLAUDE_CODE_SUBAGENT_MODEL;
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_AUTH_TOKEN;
  if (!Object.keys(env).length) delete settings.env;
  return [plannedJson(file, settings)];
}

function claudeDesktop(files: File[]): PlannedFile[] {
  const configs = files.slice(0, 2).map(file => jsonObject(file.path, file));
  if (!configs.some(data => data.deploymentMode === '3p')) return [];
  const meta = jsonObject(files[2].path, files[2]);
  if (meta.appliedId !== CLAUDE_DESKTOP_PROFILE) unsupported('Claude 桌面端当前的第三方配置');
  // Leave the inactive 3p library, preferences and existing sign-in data intact.
  return configs.flatMap((data, i) => data.deploymentMode === '3p'
    ? [plannedJson(files[i], { ...data, deploymentMode: '1p' })] : []);
}

function jsonc(text: string) {
  const errors: ParseError[] = [];
  const data = parseJsonc(text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true });
  if (errors.length || !data || Array.isArray(data) || typeof data !== 'object') throw new SwitchIssue('请先检查当前客户端的 JSON 配置格式。');
  return data;
}
function updateJsonc(text: string, keys: string[], value?: string): string {
  const input = text.replace(/^\uFEFF/, '');
  // Match the native parser's last occurrence semantics for duplicate parents.
  let parent = parseTree(input);
  for (const key of keys.slice(0, -1)) parent = parent?.children?.findLast(property => property.children?.[0].value === key)?.children?.[1];
  if (parent?.type !== 'object') return unsupported('当前模型设置');
  const start = parent.offset, end = start + parent.length, fragment = input.slice(start, end);
  const updated = applyEdits(fragment, modify(fragment, keys.slice(-1), value, {}));
  return text.slice(0, text.length - input.length) + input.slice(0, start) + updated + input.slice(end);
}

function gemini([settings, envFile]: File[], ctx: Context): PlannedFile[] {
  const env = parseEnv(envFile.before), current = settings.existed ? jsonc(settings.before) : {};
  const model = env.GEMINI_MODEL;
  const auth = current.security?.auth?.selectedType;
  if (!env.GOOGLE_GEMINI_BASE_URL && !env.GEMINI_API_KEY && auth !== 'gemini-api-key') return [];
  if (!managedEndpoint(ctx, 'gemini', env.GOOGLE_GEMINI_BASE_URL, env.GEMINI_API_KEY, env.GEMINI_MODEL)
    || (auth && auth !== 'gemini-api-key' && auth !== 'oauth-personal')) unsupported('Gemini CLI 认证');
  const gateway = localEndpoint(env.GOOGLE_GEMINI_BASE_URL, '') && !!env.GEMINI_API_KEY
    && env.GEMINI_API_KEY === ctx.store.settings.read().gatewayToken;
  // Keep comments and unrelated variables, even in a multiline .env. Reparse to ensure no other values changed.
  const keys = ['GOOGLE_GEMINI_BASE_URL', 'GOOGLE_GENAI_API_VERSION', 'GEMINI_API_KEY', 'GEMINI_MODEL'];
  const assignments = new RegExp('^[ \\t]*(?:export[ \\t]+)?(?:' + keys.join('|') + ')[ \\t]*(?:=|:[ \\t]+)[^\\r\\n]*(?:\\r?\\n|$)', 'gm');
  const after = envFile.before.replace(/^\uFEFF/, '').replace(assignments, '');
  for (const key of keys) delete env[key];
  if (!isDeepStrictEqual(env, parseEnv(after))) throw new SwitchIssue('Gemini 环境文件含有无法安全区分的变量，请先检查 .env。');
  const changes: PlannedFile[] = [];
  if (settings.existed) {
    let next = settings.before;
    if (auth === 'gemini-api-key') next = updateJsonc(next, ['security', 'auth', 'selectedType'], 'oauth-personal');
    const selected = current.model?.name;
    const clearModel = (model && selected === model) || (gateway && !!relayModelProvider(ctx.store.listProviders(), selected));
    if (clearModel) next = updateJsonc(next, ['model', 'name']);
    const result = jsonc(next);
    if (result.security?.auth?.selectedType === 'gemini-api-key') unsupported('Gemini CLI 重复认证设置');
    if (clearModel && result.model?.name !== undefined) unsupported('Gemini CLI 重复模型设置');
    if (next !== settings.before) changes.push({ ...settings, after: next });
  }
  return [...changes, { ...envFile, after }];
}

function copilot([registry, settings]: File[], ctx: Context): PlannedFile[] {
  const selected = settings.existed ? jsonc(settings.before).model : undefined;
  // A second-file failure may already have cleared the model selection. Retry
  // cleanup only for a single proven registry entry belonging to this binding.
  const retry = selected === undefined && !!ctx.state?.providerId && !!ctx.state.model;
  if (!retry && (typeof selected !== 'string' || !selected.includes('/'))) return [];
  const data = jsonObject(registry.path, registry);
  let name = typeof selected === 'string' ? /^(yunqiao(?:-\d+)?)\/selected$/.exec(selected)?.[1] : undefined;
  if (retry) {
    const expected = ctx.state!.mode === 'direct' ? ctx.state!.model : ctx.state!.providerId + '/' + ctx.state!.model;
    const matches = data.models?.filter((entry: any) => /^yunqiao(?:-\d+)?$/.test(entry.provider) &&
      entry.id === 'selected' && entry.wireModel === expected && entry.modelId === ctx.state!.model);
    if (!matches?.length) return [];
    if (matches.length === 1) name = matches[0].provider;
  }
  if (!name) return unsupported('Copilot CLI 当前模型');
  const provider = data.providers?.find((entry: any) => entry.name === name);
  const model = data.models?.find((entry: any) => entry.provider === name && entry.id === 'selected');
  if (!provider || !model || !managedEndpoint(ctx, 'openai-chat', provider.baseUrl, provider.apiKey ?? '', model.wireModel)) unsupported('Copilot CLI 当前模型');
  const changes: PlannedFile[] = [];
  if (!retry) {
    const after = updateJsonc(settings.before, ['model']);
    if (jsonc(after).model !== undefined) unsupported('Copilot CLI 重复模型设置');
    changes.push({ ...settings, after });
  }
  data.models = data.models.filter((entry: any) => entry !== model);
  if (!data.models.some((entry: any) => entry.provider === name)) data.providers = data.providers.filter((entry: any) => entry !== provider);
  return [...changes, plannedJson(registry, data)];
}

/** Desktop only. Review and apply derive all paths from the adapter; no credential or file contents cross IPC. */
export function officialSwitch(store: AuroraStore, payload: unknown): OfficialSwitchResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, message: '请选择要切换的官方客户端。' };
  const input = payload as Record<string, unknown>;
  const { agentId, revision } = input;
  if (Object.keys(input).some(key => !['agentId', 'revision'].includes(key)) ||
    typeof agentId !== 'string' || !['codex-cli', 'chatgpt-desktop', 'codex-desktop', 'claude-code', 'claude-desktop', 'gemini-cli', 'copilot-cli'].includes(agentId)
    || (revision !== undefined && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)))) {
    return { ok: false, message: '官方登录参数无效，请重新选择客户端。' };
  }
  try {
    const shared = CODEX_STATE_IDS.some(id => id === agentId);
    const canonical = shared ? 'codex-cli' : agentId as AgentId;
    const ids = shared ? CODEX_STATE_IDS : [canonical];
    const snapshot = store.readAgentSnapshot();
    const states = ids.map(id => snapshot.states[id]).filter(state => state?.connected || state?.pendingReapply);
    const state = states[0];
    const paths = getAdapter(canonical, state?.connected && !state.pendingReapply ? state.configPath : undefined)!.configPaths();
    if (!paths.length || states.some(entry => entry.configPath && !sameConfigPath(entry.configPath, paths[0]))) {
      throw new SwitchIssue('客户端配置目录已变化或存在多个候选目录。请先确认当前配置位置并重新检测。');
    }
    // Do not load Claude's onboarding/account file or the inactive desktop API profile.
    const inputs = paths.slice(0, canonical === 'claude-code' ? 1 : canonical === 'claude-desktop' ? 3 : paths.length).map(snapshotConfigText);
    const ctx: Context = { store, state, unchanged: false };
    if (state?.backupPath && canonical !== 'claude-desktop') {
      try {
        // Only compare the endpoint-bearing file. An already completed first
        // write or unrelated onboarding changes must not invalidate that proof.
        const source = inputs[canonical === 'gemini-cli' ? 1 : 0];
        ctx.unchanged = matchesInstalledFile(canonical, state.backupPath, paths, source);
      } catch { /* Missing old manifests do not block independently verifiable managed fields. */ }
    }
    const changes = shared ? codex(inputs[0], ctx) : canonical === 'claude-code' ? claudeCode(inputs[0], ctx)
      : canonical === 'claude-desktop' ? claudeDesktop(inputs) : canonical === 'gemini-cli' ? gemini(inputs, ctx) : copilot(inputs, ctx);
    const reviewed = digest(JSON.stringify([agentId, snapshot.revision, inputs, changes]));
    if (revision !== undefined && revision !== reviewed) return { ok: false, message: '配置或连接记录已变化，请重新预览后再切换。' };
    const files = changes.map(change => change.path);
    const sharedNotice = shared ? 'Codex CLI 和桌面版共用此配置。如需续聊旧中转会话，可在历史会话页手动修复。' : '';
    if (!files.length && !states.length) return { ok: true, needsSwitch: false, files, message: '未发现正在使用的云桥中转配置，可在官方客户端登录。' };
    if (!revision) return { ok: true, needsSwitch: true, revision: reviewed, files,
      message: sharedNotice + (ctx.contextNotice ?? '') + (files.length ? '将先备份当前配置，再解除云桥中转。保留供应商、已有登录、执行权限和历史文件。'
        : '当前配置已不再使用云桥中转，将清除旧连接记录，不会改写客户端文件。') };
    const backup = files.length ? applyPlan(canonical, changes) : undefined;
    detectReset();
    try {
      // Only remember a previously applied choice. Never replay an imported record,
      // saved secrets, onboarding or elevated execution settings on a later switch.
      const lastRelay = backup && state?.connected && !state.pendingReapply && state.providerId && state.model
        && state.providerId !== 'official' && store.getProvider(state.providerId)
        ? { providerId: state.providerId, model: state.model, mode: state.mode ?? 'gateway', authMode: state.authMode ?? 'api',
            ...(canonical === 'claude-code' && state.modelMap ? { modelMap: state.modelMap } : {}) }
        : undefined;
      if (states.length || backup) store.saveAgentsIfUnchanged(ids.map(id => ({
        id, connected: false, pendingReapply: false, providerId: undefined, model: undefined, modelMap: undefined,
        mode: undefined, authMode: undefined, skipOnboarding: undefined, permissionMode: undefined, backupPath: undefined,
        lastRelay, officialSwitchBackup: backup,
      })), snapshot);
    } catch {
      return { ok: false, configApplied: !!backup, backup, files, message: (backup ? '客户端配置已保存，' : '') + '云桥连接记录未更新，请重新检查后重试。' };
    }
    return { ok: true, needsSwitch: false, configApplied: !!backup, files, backup,
      message: sharedNotice + '已解除云桥中转。请在官方客户端确认登录，已打开的客户端需重启才能加载新配置。' };
  } catch (error) {
    if (error instanceof SwitchIssue) return { ok: false, message: error.message };
    if (error instanceof PartialConfigApplyError) return { ok: false, message: error.message, configApplied: error.configApplied,
      partialConfig: error.configApplied, backup: error.backup, appliedFiles: error.appliedFiles, failedFile: error.failedFile };
    return { ok: false, message: '无法核对或保存当前配置，请检查文件格式、占用和目录写入权限后重试。' };
  }
}
