import { AuroraStore } from './store/index.js';
import { dayKey } from './util.js';
import { catalogPresets, ensureCatalog, refreshCatalog } from './catalog.js';
import { manageModels } from './modelManagement.js';
import { getLocalClientsSnapshot, syncLocalClients, restoreIgnoredLocalSource } from './localClients.js';
import { activeRequests } from './gateway/liveUsage.js';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { configRecoveryRevision } from './agents/configRecovery.js';
import { applyContextDefaults, isValidContextWindow } from './modelContext.js';
import { fillModelMetadata } from './modelMetadata.js';
import { readText, atomicWrite, digest, planned, restorePlanSnapshot, type PlannedFile } from './agents/configFiles.js';
import { runPermissionAction } from './agents/permissions.js';
import { getCoexistCatalog } from './gateway/coexist.js';
import { buildGatewayModelCatalog, isDiscoverableChatModel } from './agents/modelCatalog.js';
import { planGatewayModelCatalog, serializeGatewayModelCatalog } from './agents/catalogStorage.js';
import { readHistoryModelCoverage } from './agents/historyModelCoverage.js';
import { runExtensionAction } from './extensions/index.js';
import { AGENT_ADAPTERS, detectReset, getAdapter, connectionParameters, exportEnvScript, configureDesktopPath, codexPlan, planRevision, type ConnectContext } from './agents/adapters.js';
import { claudeDesktopConfigFiles, resolveClaudeDesktopConfig } from './claudeDesktopPaths.js';
import { detectAllAsync, detectDesktopAsync } from './agents/detectionAsync.js';
import { resumeCommand } from './sessions.js';
import { scanSessionsAsync, readSessionAsync, exportSessionAsync, listCodexAssetsAsync, codexLocalUsageAsync } from './readOnlyJobs.js';
import { BUILTIN_MIDDLEWARE, SAMPLE_PLUGIN, getMiddlewareStatus } from './plugins/middleware.js';
import { desktopInfo, launchAndInject, injectorStatus, BUILTIN_INJECT_SCRIPTS } from './injector.js';
import { diagnoseSessions, repairSessions, toggleCodexAsset, readAgentsMd, writeAgentsMd, readCodexFlags, writeCodexFlag, CODEX_FLAGS } from './codex.js';
import { isWebPage, openUpstream, readAll, upstreamFailure } from './gateway/upstream.js';
import { buildUpstreamHttp, parseClientRequest } from './protocol/index.js';
import { geminiApiBase } from './protocol/geminiBase.js';
import { compactionSettings, saveCompactionSettings } from './gateway/compactionPolicy.js';
import { runModelFingerprint } from './modelFingerprint.js';
import type { GatewayStatus } from './gateway/server.js';
import type { Provider, ProviderModel, UsageRecord } from './store/types.js';
import { buildInfo } from './buildInfo.js';
import { runHistoryRepairAction } from './historyRepair.js';
import { runSessionIndexRepairAction } from './sessionIndexRepair.js';
import {
  checkUpdate,
  fetchCloudCatalog,
  importCloudProviders,
} from './cloud.js';
import { GITHUB_RELEASE_PAGE } from './releaseSources.js';
import { providerBalance } from './providerBalance.js';
import { diagnoseClient } from './clientDiagnostics.js';
import { testClientConnection, cancelClientConnectionTest } from './clientConnectionTest.js';
import { preferredProviderKey } from './providerCredentials.js';
import { prepareClientHistory, recoverClientHistory, applyClientHistory, retryClientHistory, historyPreviewRevision, clientConnectionRevision, clientHistoryContext, CODEX_STATE_IDS, type PreparedClientHistory } from './agentHistory.js';
import { assertClientsStopped, type HistoryContext } from './historyRepairIO.js';
import { discoverHistoryProviderIds } from './agents/historyProviders.js';

/**
 * 与 Electron 无关的动作层：桌面端的 IPC 和网关的 /api/rpc 共用同一份实现，
 * 这样 Web 控制台 / 手机端拿到的行为和桌面端完全一致。
 */

export interface ActionDeps {
  store: AuroraStore;
  gatewayStatus: () => GatewayStatus;
  gatewayUrl: () => string;
  restartGateway?: () => Promise<void>;
  resetCooldowns?: () => void;
  platform?: string;
  version?: string;
  dataDir: string;
  localClientWarnings?: string[];
  /** Trusted main-process/test context; never populated from an RPC payload. */
  historyContext?: HistoryContext;
}

interface ClientFileSnapshot { path: string; existed: boolean; content: string }
interface ClientFileExpected { existed: boolean; hash: string }
// A preview open in this process must not expire while the customer decides.
// Bound the cache by recent usage, never by elapsed time.
const historyProviderSnapshots = new Map<string, readonly string[]>();
// A failed merge or a verified backup conflict can grant a recovery offer.
// A second, separately reviewed revision is required before it can authorize a write.
const backupRecoveryOffers = new Map<string, { scope: string; baseline: string; rebuild: boolean; revision?: string }>();
const expiredRecovery = () => ({ ok: false, message: '恢复点或连接选择已变化，请按当前配置重新预览后再保存。', files: [], warnings: [] });
const historyProviderSnapshotKey = (deps: ActionDeps, configPath: string, revision: string) => JSON.stringify([path.resolve(deps.store.dir), path.resolve(configPath), revision]);
function rememberHistoryProviders(deps: ActionDeps, configPath: string, revision: string, ids: readonly string[]) {
  const key = historyProviderSnapshotKey(deps, configPath, revision); historyProviderSnapshots.delete(key);
  while (historyProviderSnapshots.size >= 128) historyProviderSnapshots.delete(historyProviderSnapshots.keys().next().value!);
  historyProviderSnapshots.set(key, Object.freeze([...ids]));
}
interface GatewayCatalogPreviewSnapshot {
  enabled: boolean;
  clientRevision: string;
  connectionRevision: string;
  catalog?: { path: string; existed: boolean; beforeDigest: string; afterDigest: string; revision: string };
}
const gatewayCatalogSnapshots = new Map<string, GatewayCatalogPreviewSnapshot>();
function rememberGatewayCatalog(deps: ActionDeps, configPath: string, revision: string, snapshot: GatewayCatalogPreviewSnapshot) {
  const key = historyProviderSnapshotKey(deps, configPath, revision); gatewayCatalogSnapshots.delete(key);
  while (gatewayCatalogSnapshots.size >= 128) gatewayCatalogSnapshots.delete(gatewayCatalogSnapshots.keys().next().value!);
  gatewayCatalogSnapshots.set(key, structuredClone(snapshot));
}
function snapshotClientFiles(paths: string[]): ClientFileSnapshot[] {
  return paths.map(file => ({ path: file, content: readText(file), existed: fs.existsSync(file) }));
}
/** Never undo another application's edit while recovering a failed state commit. */
function rollbackClientFiles(files: ClientFileSnapshot[], expected: Map<string, ClientFileExpected>): string[] {
  const failed: string[] = [];
  for (const file of [...files].reverse()) {
    try {
      const current = snapshotClientFiles([file.path])[0], currentHash = digest(current.content);
      if (current.existed === file.existed && currentHash === digest(file.content)) continue;
      const applied = expected.get(file.path);
      if (!applied || current.existed !== applied.existed || currentHash !== applied.hash) { failed.push(file.path); continue; }
      if (file.existed) atomicWrite(file.path, file.content, { existed: current.existed, content: current.content });
      else if (current.existed) fs.unlinkSync(file.path);
    } catch { failed.push(file.path); }
  }
  return failed;
}
function clientStateFailure(backup?: string) {
  detectReset();
  return { ok: false, configApplied: true, partialConfig: false, pendingReapply: true, ...(backup ? { backup } : {}),
    message: `云桥连接记录未能保存；客户端配置已写入并保留，不会自动还原。可手动检查并恢复首次接入前的备份：${backup || '客户端备份目录'}` };
}
function clientPrewriteFailure(files: ClientFileSnapshot[], expected: Map<string, ClientFileExpected>, backup: string | undefined, reason: string) {
  const failed = rollbackClientFiles(files, expected);
  detectReset();
  return { ok: false, ...(backup ? { backup } : {}), message: `${reason}；${failed.length ? `部分目录文件无法安全清理或已被其他程序修改，请手动检查：${failed.join('、')}` : '已清理本次未应用的目录变更'}${backup ? `；首次接入前备份保留：${backup}` : ''}` };
}
/** Remove or restore a managed model catalog only when the client config is confirmed unchanged. */
function cleanupUnappliedCatalog(plan: PlannedFile): string[] {
  const file: ClientFileSnapshot = { path: plan.path, existed: plan.existed, content: plan.before };
  const expected = new Map([[plan.path, { existed: true, hash: digest(plan.after) }]]);
  return rollbackClientFiles([file], expected);
}
function compareClientFilePath(file: string): string {
  try { return path.resolve(fs.realpathSync.native(file)); }
  catch { return path.resolve(file); }
}

const settingsQueues = new WeakMap<AuroraStore, Promise<unknown>>();
async function saveSettingsAndRestart(deps: ActionDeps, payload: any) {
  const previous = settingsQueues.get(deps.store) || Promise.resolve();
  const task = previous.catch(() => undefined).then(async () => {
    const before = deps.store.getSettings();
    const next = deps.store.saveSettings(payload);
    try {
      if (next.gatewayPort !== before.gatewayPort || next.gatewayHost !== before.gatewayHost || next.lanShare !== before.lanShare) await deps.restartGateway?.();
    } catch (error) {
      try { deps.store.settings.restoreIfUnchanged(before, next); }
      catch {
        try { await deps.restartGateway?.(); }
        catch { throw new Error('网关重启失败；配置随后已变化或无法恢复，已保留当前文件，当前网关也未能启动，请检查系统设置'); }
        throw new Error('网关重启失败；配置随后已变化或无法恢复，已保留当前文件并按当前配置恢复网关，请检查系统设置');
      }
      try { await deps.restartGateway?.(); }
      catch (restoreError) { throw new Error(`${String((error as Error).message)}；原配置已还原，但原网关重启失败：${String((restoreError as Error).message)}`); }
      throw error;
    }
    return next;
  });
  settingsQueues.set(deps.store, task);
  try { return await task; }
  finally { if (settingsQueues.get(deps.store) === task) settingsQueues.delete(deps.store); }
}


/** 各客户端的官方下载地址（拿不准的留空，界面上就不显示按钮，避免给错链接） */
const store = (q: string) => 'ms-windows-store://search/?query=' + encodeURIComponent(q);

const AGENT_DOWNLOADS: Record<string, { win?: string; winAlt?: string; mac?: string; linux?: string; note?: string }> = {
  'copilot-app': { win: 'https://github.com/github/app', mac: 'https://github.com/github/app' },
  'copilot-cli': { win: 'https://github.com/github/copilot-cli', mac: 'https://github.com/github/copilot-cli' },
  'vscode-copilot': { win: 'https://marketplace.visualstudio.com/items?itemName=GitHub.copilot-chat', mac: 'https://marketplace.visualstudio.com/items?itemName=GitHub.copilot-chat' },
  'trae-cn': { win: 'https://www.trae.cn/ide/download', mac: 'https://www.trae.cn/ide/download' },
  'jetbrains-ai': { win: 'https://plugins.jetbrains.com/plugin/22282-jetbrains-ai-assistant', mac: 'https://plugins.jetbrains.com/plugin/22282-jetbrains-ai-assistant' },
  'qoder-desktop': { win: 'https://docs.qoder.com/qoder/install-windows', mac: 'https://docs.qoder.com/qoder/install-macos' },
  'cherry-studio': { win: 'https://github.com/CherryHQ/cherry-studio/releases/latest', mac: 'https://github.com/CherryHQ/cherry-studio/releases/latest' },
  'cline': { win: 'https://marketplace.visualstudio.com/items?itemName=saoudrizwan.claude-dev', mac: 'https://marketplace.visualstudio.com/items?itemName=saoudrizwan.claude-dev' },
  'claude-code': { win: store('Node.js LTS'), winAlt: 'https://docs.claude.com/en/docs/claude-code/setup', mac: 'https://docs.claude.com/en/docs/claude-code/setup', linux: 'https://docs.claude.com/en/docs/claude-code/setup', note: '需要 Node.js 18+，装完运行 claude 登录' },
  'claude-desktop': { win: store('Claude'), winAlt: 'https://claude.ai/download', mac: 'https://claude.ai/download', note: '官方桌面客户端' },
  'codex-cli': { win: store('Windows Terminal'), winAlt: 'https://github.com/openai/codex/releases', mac: 'https://github.com/openai/codex/releases', linux: 'https://github.com/openai/codex/releases', note: 'Codex CLI 与桌面版同源' },
  'codex-desktop': { win: store('Codex'), winAlt: 'https://chatgpt.com/codex', mac: 'https://chatgpt.com/codex', note: '从 ChatGPT 官网下载 Codex 桌面版' },
  'chatgpt-desktop': { win: store('ChatGPT'), winAlt: 'https://chatgpt.com/download', mac: 'https://chatgpt.com/download', note: '官方桌面客户端' },
  'gemini-cli': { win: store('Node.js LTS'), winAlt: 'https://github.com/google-gemini/gemini-cli', mac: 'https://github.com/google-gemini/gemini-cli', linux: 'https://github.com/google-gemini/gemini-cli', note: 'npm i -g @google/gemini-cli' },
  'qwen-code': { win: 'https://github.com/QwenLM/qwen-code', mac: 'https://github.com/QwenLM/qwen-code', linux: 'https://github.com/QwenLM/qwen-code' },
  opencode: { win: 'https://github.com/sst/opencode', mac: 'https://github.com/sst/opencode', linux: 'https://github.com/sst/opencode' },
  deepseek: { win: 'https://platform.deepseek.com', mac: 'https://platform.deepseek.com', note: '先去开放平台拿 API Key' },
  'kimi-code': { win: 'https://platform.moonshot.cn', mac: 'https://platform.moonshot.cn' },
  antigravity: { win: 'https://antigravity.google', mac: 'https://antigravity.google' },
  'antigravity-ide': { win: 'https://antigravity.google', mac: 'https://antigravity.google' },
};

function downloadsFor(id: string) {
  const d = AGENT_DOWNLOADS[id];
  if (!d) return undefined;
  const isWin = process.platform === 'win32';
  return {
    ...d,
    current: isWin ? d.win : process.platform === 'darwin' ? d.mac : d.linux,
    alt: isWin ? d.winAlt : undefined,
    storeHint: isWin && !!d.win?.startsWith('ms-windows-store:'),
  };
}

export async function testProvider(deps: ActionDeps, payload: { providerId: string; model?: string }) {
  const p = deps.store.getProvider(payload.providerId);
  if (!p) return { ok: false, message: '供应商不存在' };
  const key = preferredProviderKey(p);
  if (!key) return { ok: false, message: '请检查供应商地址并启用密钥槽。公网服务还需要填写 API Key。' };
  const model = payload.model ?? p.models[0]?.id ?? '';
  if (!model) return { ok: false, message: '还没有配置模型' };
  const t0 = Date.now();
  try {
    const ir = parseClientRequest('openai-chat', {
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 8,
      stream: false,
    });
    const req = buildUpstreamHttp(
      ir,
      {
        baseUrl: p.baseUrl,
        apiKey: key.key,
        format: p.format,
        model,
        maxTokens: 8,
        extraHeaders: p.headers,
        supportsThinking: false,
      },
      'openai-chat',
    );
    const res = await openUpstream(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      proxy: p.proxy || deps.store.getSettings().proxy || undefined,
      timeoutMs: 30000,
    });
    const text = await readAll(res.stream, 512 * 1024);
    let response: any;
    try { response = JSON.parse(text); } catch { /* invalid API response */ }
    const valid = response && !response.error && (
      p.format === 'anthropic' ? response.type === 'message' && Array.isArray(response.content) :
      p.format === 'openai-chat' ? Array.isArray(response.choices) && !!response.choices[0]?.message :
      p.format === 'openai-responses' ? Array.isArray(response.output) && response.status !== 'failed' :
      Array.isArray(response.candidates) && response.candidates.length > 0
    );
    const ok = res.status >= 200 && res.status < 300 && !!valid;
    const html = isWebPage(text, res.headers['content-type']);
    return {
      ok,
      status: res.status,
      latencyMs: Date.now() - t0,
      message: ok ? `连通正常（${Date.now() - t0}ms）` : (html || response?.error || res.status >= 300
        ? upstreamFailure(res.status, html) : `接口返回 HTTP ${res.status}，但内容不符合 ${p.format} 响应格式`),
      ...(ok ? { sample: text.slice(0, 800) } : {}),
    };
  } catch {
    return { ok: false, message: '连接或响应读取失败，请检查 API 地址、网络和代理', latencyMs: Date.now() - t0 };
  }
}

async function readProviderModelPages(endpoint: string, format: Provider['format'], headers: Record<string, string>, proxy?: string):
  Promise<{ records: any[] } | { error: string; retryPath?: boolean; missing?: boolean }> {
  const url = new URL(endpoint);
  const cursors = new Set<string>();
  const records: any[] = [];
  const signal = AbortSignal.timeout(60_000);
  let bytes = 0;
  for (let page = 1; page <= 100; page++) {
    let json, status = 0, html = false, received = false;
    try {
      const res = await openUpstream(url.href, { method: 'GET', headers, proxy, timeoutMs: 15000, signal });
      status = res.status;
      const text = await readAll(res.stream, 4 * 1024 * 1024);
      received = true;
      html = isWebPage(text, res.headers['content-type']);
      bytes += Buffer.byteLength(text);
      if (status >= 200 && status < 300) json = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch { /* Classify below without passing through transport or parsing errors. */ }
    const list = json?.data ?? json?.models;
    const failed = json?.error || json?.success === false;
    if (!Array.isArray(list) || failed) {
      const reason = status >= 300 || html || failed ? upstreamFailure(status, html)
        : received ? '返回格式不符合预期，请检查 API 地址和协议' : '网络请求失败，请检查网络或代理后重试';
      if (page > 1) return { error: `模型列表第 ${page} 页读取失败（${reason}），已保留本地模型` };
      return { error: reason, retryPath: true, missing: status === 404 || status === 405 };
    }
    if (records.length + list.length > 10000 || bytes > 16 * 1024 * 1024) {
      return { error: '模型列表超过同步大小上限，已保留本地模型' };
    }
    records.push(...list);
    let cursor;
    if (format === 'gemini') {
      cursor = json.nextPageToken;
      if (cursor == null || cursor === '') return { records };
    } else if (format === 'anthropic' || json.has_more === true) {
      if (json.has_more == null || json.has_more === false) return { records };
      cursor = json.has_more === true ? json.last_id : undefined;
    } else return { records };
    if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor)) {
      return { error: '模型列表分页游标无效或重复，已保留本地模型' };
    }
    cursors.add(cursor);
    url.searchParams.set(format === 'gemini' ? 'pageToken' : 'after_id', cursor);
  }
  return { error: '模型列表超过 100 页仍未读完，已保留本地模型' };
}

// getSettings() may migrate legacy files. Discovery must leave them untouched.
const modelProxy = (store: AuroraStore, provider: Provider) => provider.proxy || store.settings.read().proxy || '';

// Keep credentials out of snapshots; selection must still match the current service.
function modelConnection(store: AuroraStore, provider: Provider): string {
  return digest(JSON.stringify({ baseUrl: provider.baseUrl, format: provider.format,
    headers: provider.headers, proxy: modelProxy(store, provider),
    keys: provider.apiKeys.map(k => ({ key: k.key, enabled: k.enabled })) }));
}
interface ModelDiscovery {
  providerId: string;
  connection: string;
  expires: number;
  candidates: Map<string, ProviderModel>;
  selected: Set<string>;
}
const modelDiscoveries = new WeakMap<AuroraStore, Map<string, ModelDiscovery>>();
function rememberModelDiscovery(store: AuroraStore, providerId: string, connection: string, candidates: ProviderModel[]) {
  let cache = modelDiscoveries.get(store);
  if (!cache) { cache = new Map(); modelDiscoveries.set(store, cache); }
  const now = Date.now();
  for (const [key, entry] of cache) if (entry.expires <= now) cache.delete(key);
  while (cache.size >= 8) cache.delete(cache.keys().next().value!);
  const token = randomUUID();
  cache.set(token, { providerId, connection, expires: now + 30 * 60_000,
    candidates: new Map(structuredClone(candidates).map(model => [model.id, model])), selected: new Set() });
  return token;
}
function addSelectedModel(store: AuroraStore, { providerId, modelId, discoveryToken }: { providerId: string; modelId: string; discoveryToken?: string }) {
  if (discoveryToken === undefined) return store.appendProviderModel(providerId, modelId);
  const entry = modelDiscoveries.get(store)?.get(discoveryToken);
  const candidate = entry?.candidates.get(modelId);
  if (!entry || entry.providerId !== providerId || entry.expires <= Date.now() || !candidate) {
    throw new Error('模型列表已过期或选择不匹配，请重新获取列表或手动输入模型 ID。');
  }
  store.appendProviderModel(providerId, modelId, provider => {
    store.settings.invalidate();
    if (modelConnection(store, provider) !== entry.connection) throw new Error('供应商连接配置已变化，请重新获取模型列表。');
    if (entry.selected.has(modelId) && !provider.models.some(m => m.id === modelId)) throw new Error('此模型已被删除，请重新获取模型列表。');
    return candidate;
  });
  // Allow the same snapshot to supply several Claude roles and idempotent retries.
  entry.selected.add(modelId);
}

export async function fetchProviderModels(deps: ActionDeps, payload: { providerId: string; previewOnly?: boolean }) {
  deps.store.providers.invalidate();
  deps.store.settings.invalidate();
  const p = deps.store.getProvider(payload.providerId);
  if (!p) return { ok: false, models: [], message: '供应商已不存在，请刷新列表' };
  if (payload.previewOnly !== undefined && typeof payload.previewOnly !== 'boolean') return { ok: false, models: p.models, message: '模型列表请求参数无效' };
  if (payload.previewOnly && !p.enabled) return { ok: false, models: p.models, message: '供应商已停用，请重新选择' };
  if (!p.baseUrl.trim()) return { ok: false, models: p.models, message: '请先填写供应商的实际 API 地址，再同步模型' };
  const startedConnection = modelConnection(deps.store, p), startedModels = new Map(p.models.map(m => [m.id, m]));
  const currentProvider = () => {
    deps.store.providers.invalidate();
    deps.store.settings.invalidate();
    const current = deps.store.getProvider(p.id);
    if (!current) return { ok: false, models: [], message: '供应商已删除，本次同步结果已丢弃' } as const;
    if (payload.previewOnly && !current.enabled) return { ok: false, models: current.models, message: '供应商已停用，请重新选择' } as const;
    if (modelConnection(deps.store, current) !== startedConnection) return { ok: false, models: current.models, message: '供应商连接配置已变化，请重新同步模型' } as const;
    return { ok: true, current } as const;
  };
  const key = preferredProviderKey(p);
  const base = p.baseUrl.replace(/\/+$/, '');
  const urls = p.format === 'gemini'
    ? [`${geminiApiBase(base)}/models`]
    : [...new Set([`${base}${/\/v1$/.test(base) ? '' : '/v1'}/models`, `${base}/models`])];
  const headers: Record<string, string> = {};
  if (p.format === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  if (key?.key.trim()) {
    if (p.format === 'anthropic') headers['x-api-key'] = key.key;
    else if (p.format === 'gemini') headers['x-goog-api-key'] = key.key;
    else headers.authorization = `Bearer ${key.key}`;
  }
  let failure: string | undefined, missing: string | undefined;
  for (const url of urls) {
    if (failure || missing) {
      const latest = currentProvider();
      if (!latest.ok) return latest;
    }
    try {
      const catalog = await readProviderModelPages(url, p.format, { ...headers, ...p.headers }, modelProxy(deps.store, p) || undefined);
      if ('error' in catalog) {
        if (!catalog.retryPath) {
          const latest = currentProvider();
          return latest.ok ? { ok: false, models: latest.current.models, message: catalog.error } : latest;
        }
        // A compatibility path returning 404 must not hide the original diagnostic.
        if (catalog.missing) missing ??= catalog.error;
        else failure ??= catalog.error;
        continue;
      }
      const list = catalog.records;
      let skippedNonChat = false;
      const models = new Map<string, ProviderModel>();
      for (const x of list) {
        const rawId = x?.id ?? x?.name;
        if (typeof rawId !== 'string') continue;
        const id = rawId.replace(/^models\//, '').trim();
        if (!id || id.length > 512 || /[\s\u0000-\u001f]/.test(id)) continue;
        if (!isDiscoverableChatModel(x, p.format)) {
          skippedNonChat = true;
          continue;
        }
        const context = [x.context_window, x.input_token_limit, x.inputTokenLimit, x.context_length, x.max_input_tokens].find(isValidContextWindow);
        const maxOutput = [x.max_output_tokens, x.output_token_limit, x.outputTokenLimit].find(isValidContextWindow);
        const tools = [x.capabilities?.tools, x.supports_function_calling].find(value => typeof value === 'boolean');
        const thinking = [x.capabilities?.thinking, x.capabilities?.reasoning, x.reasoning].find(value => typeof value === 'boolean');
        const explicitVision = [x.capabilities?.vision, x.vision, x.supports_vision].find(value => typeof value === 'boolean');
        const modalities = [x.input_modalities, x.architecture?.input_modalities, x.modalities?.input]
          .find(value => Array.isArray(value) && value.length && value.every(item => typeof item === 'string' && item.length));
        const vision = explicitVision ?? (modalities ? modalities.includes('image') : undefined);
        const capabilities = { ...(typeof thinking === 'boolean' ? { thinking } : {}), ...(typeof vision === 'boolean' ? { vision } : {}),
          ...(typeof tools === 'boolean' ? { tools } : {}) };
        // A later page can supply limits missing from the first page. Merge before recommending defaults.
        models.set(id, fillModelMetadata(models.get(id) ?? { id }, { id, contextWindow: context, maxOutput, capabilities }));
      }
      if (models.size || skippedNonChat) {
        // A network response must not restore a deleted provider or overwrite edits made while it was loading.
        const latest = currentProvider();
        if (!latest.ok) return latest;
        const current = latest.current;
        if (!models.size) return { ok: false, models: current.models, message: '供应商返回的列表中没有适用于当前协议的对话模型' };
        const merged = [...current.models];
        const modelIndex = new Map(merged.map((model, index) => [model.id, index]));
        if (payload.previewOnly) {
          const candidates = [...models.values()]
            .filter(m => !modelIndex.has(m.id) && !startedModels.has(m.id))
            .map(applyContextDefaults);
          return { ok: true, models: [...merged, ...candidates], candidateIds: candidates.map(m => m.id), added: candidates.length, updated: 0,
            ...(candidates.length ? { discoveryToken: rememberModelDiscovery(deps.store, p.id, startedConnection, candidates) } : {}) };
        }
        for (const m of models.values()) {
          const index = modelIndex.get(m.id);
          if (index !== undefined) {
            // Concurrent edits may intentionally clear limits or flags. Avoid reapplying stale metadata.
            if (JSON.stringify(startedModels.get(m.id)) !== JSON.stringify(current.models[index])) continue;
            merged[index] = applyContextDefaults(fillModelMetadata(merged[index], m));
          } else if (!startedModels.has(m.id)) {
            merged.push(applyContextDefaults(m));
          }
        }
        const updated = current.models.filter((model, index) => model !== merged[index]).length;
        let savedModels = merged;
        try { if (merged.length !== current.models.length || updated) savedModels = deps.store.saveProvider({ ...current, models: merged }).models; }
        catch { return { ok: false, models: current.models, message: '模型已获取，但本地保存失败，请检查数据目录后重试' }; }
        return { ok: true, models: savedModels, added: merged.length - current.models.length, updated };
      }
      failure ??= list.length ? '未找到有效的模型 ID' : '供应商返回的列表为空';
    } catch {
      failure ??= '无法读取，请核对 API 地址和协议';
    }
  }
  const latest = currentProvider();
  if (!latest.ok) return latest;
  return { ok: false, models: latest.current.models,
    message: `模型列表同步失败（${failure ?? missing ?? '请核对 API 地址'}）。已保留本地模型，可手动添加模型` };
}

export function summarizeUsage(records: UsageRecord[], singleDay?: string) {
  const byDay = new Map<string, { cost: number; tokens: number; calls: number; unpricedCalls: number }>();
  const byProvider = new Map<string, { cost: number; tokens: number; calls: number; unpricedCalls: number; name: string }>();
  const byModel = new Map<string, { cost: number; tokens: number; calls: number; unpricedCalls: number }>();
  const byAgent = new Map<string, { calls: number; tokens: number }>();
  let totalIn = 0,
    totalOut = 0,
    totalCost = 0,
    totalCache = 0,
    totalCacheWrite = 0,
    cacheInput = 0,
    cacheReports = 0,
    cacheWriteReports = 0,
    errors = 0,
    unpricedCalls = 0;

  for (const r of records) {
    const day = singleDay ?? dayKey(new Date(r.ts));
    const tokens = r.inputTokens + r.outputTokens;
    totalIn += r.inputTokens;
    totalOut += r.outputTokens;
    const unknownPrice = r.costKnown === false && r.status >= 200 && r.status < 300 ? 1 : 0;
    const cost = r.costKnown === false ? 0 : r.cost;
    unpricedCalls += unknownPrice;
    totalCost += cost;
    totalCache += r.cacheRead || 0;
    totalCacheWrite += r.cacheWrite || 0;
    if (r.cacheWriteKnown || r.cacheWrite > 0) cacheWriteReports++;
    if (r.cacheReadKnown || r.cacheRead > 0) { cacheInput += r.inputTokens; cacheReports++; }
    if (r.error || r.status < 200 || r.status >= 400) errors++;
    const d = byDay.get(day) ?? { cost: 0, tokens: 0, calls: 0, unpricedCalls: 0 };
    byDay.set(day, { cost: d.cost + cost, tokens: d.tokens + tokens, calls: d.calls + 1, unpricedCalls: d.unpricedCalls + unknownPrice });
    const p = byProvider.get(r.providerId) ?? { cost: 0, tokens: 0, calls: 0, unpricedCalls: 0, name: r.providerName };
    byProvider.set(r.providerId, { cost: p.cost + cost, tokens: p.tokens + tokens, calls: p.calls + 1, unpricedCalls: p.unpricedCalls + unknownPrice, name: r.providerName });
    const mo = byModel.get(r.model) ?? { cost: 0, tokens: 0, calls: 0, unpricedCalls: 0 };
    byModel.set(r.model, { cost: mo.cost + cost, tokens: mo.tokens + tokens, calls: mo.calls + 1, unpricedCalls: mo.unpricedCalls + unknownPrice });
    const ag = byAgent.get(r.agent) ?? { calls: 0, tokens: 0 };
    byAgent.set(r.agent, { calls: ag.calls + 1, tokens: ag.tokens + tokens });
  }

  return {
    totals: {
      inputTokens: totalIn,
      outputTokens: totalOut,
      cacheRead: totalCache,
      cacheWrite: totalCacheWrite,
      cacheRate: cacheInput ? Math.min(1, totalCache / cacheInput) : 0,
      cacheReports,
      cacheWriteReports,
      cost: totalCost,
      unpricedCalls,
      calls: records.length,
      errors,
    },
    byDay: [...byDay.entries()].map(([day, v]) => ({ day, ...v })).sort((a, b) => (a.day < b.day ? -1 : 1)),
    byProvider: [...byProvider.entries()].map(([id, v]) => ({ id, ...v })),
    byModel: [...byModel.entries()].map(([id, v]) => ({ id, ...v })).sort((a, b) => b.cost - a.cost),
    byAgent: [...byAgent.entries()].map(([id, v]) => ({ id, ...v })),
  };
}

/** 返回 null 表示「这个动作需要桌面端处理」 */
export async function runAction(deps: ActionDeps, action: string, payload: any): Promise<any | null> {
  const store = deps.store;
  payload = payload ?? {};
  if (action.startsWith('extension.')) return runExtensionAction(deps, action, payload);
  if (action === 'agent.permissions.preview' || action === 'agent.permissions.restore') return runPermissionAction(deps, action, payload);
  configureDesktopPath(store.readExtra<any>('extensions.json', {})?.connection?.exePath);
  if (action.startsWith('codex.repair.')) return runHistoryRepairAction(action, payload);
  if (action.startsWith('codex.indexRepair.')) return runSessionIndexRepairAction(action, payload);
  switch (action) {
    case 'model.fingerprint':
      if (deps.platform === 'web') throw new Error('请在桌面端发起模型指纹探测');
      return runModelFingerprint(store, payload);
    case 'codex.compaction.get':
    case 'codex.compaction.save': {
      if (deps.platform === 'web') throw new Error('请在桌面端管理会话压缩');
      return action === 'codex.compaction.save' ? saveCompactionSettings(store, payload) : compactionSettings(store);
    }
    case 'state.get': {
      const catalog = await ensureCatalog(store);
      const { nativeCatalog: _native, ...codexCoexist } = getCoexistCatalog(store);
      const agents = store.listAgents();
      if (!agents['chatgpt-desktop'] && agents['codex-desktop']) store.saveAgent({ ...agents['codex-desktop'], id: 'chatgpt-desktop' });
      const localClients = getLocalClientsSnapshot(store), localWarnings = deps.localClientWarnings || [];
      return {
        settings: store.getSettings(),
        providers: store.listProviders(),
        localClients: { ...localClients, ok: localClients.ok && !localWarnings.length, warnings: [...localClients.warnings, ...localWarnings] },
        codexCoexist,
        groups: store.listGroups(),
        agents: deps.platform === 'web'
          ? Object.fromEntries(Object.entries(store.listAgents()).map(([id, { lastRelay, officialSwitchBackup, ...entry }]) => [id, entry]))
          : store.listAgents(),
        plugins: store.listPlugins(),
        middlewareStatus: getMiddlewareStatus(store),
        presets: catalogPresets(store, catalog),
        catalog: { source: catalog.source, fetchedAt: catalog.fetchedAt, version: catalog.version, warning: catalog.warning, syncing: catalog.syncing },
        builtinMiddleware: BUILTIN_MIDDLEWARE.map((b) => ({
          id: b.id,
          name: b.name,
          description: b.description,
          defaultOptions: b.defaultOptions,
        })),
        agentCatalog: AGENT_ADAPTERS.map((a) => ({
          id: a.id,
          name: a.name,
          vendor: a.vendor,
          description: a.description,
          protocol: a.protocol,
          hotSwitch: a.hotSwitch,
          needsInstall: a.needsInstall,
          support: a.support,
          category: a.category,
          manualLaunch: a.manualLaunch,
          supportNote: a.supportNote,
          docsUrl: a.docsUrl,
          configPath: a.configPaths()[0],
          launchHint: a.launchHint(''),
          downloads: downloadsFor(a.id),
        })),
        gateway: deps.gatewayStatus(),
        gatewayUrl: deps.gatewayUrl(),
        dataDir: deps.dataDir,
        version: deps.version ?? '0.1.0',
        build: buildInfo,
        platform: deps.platform ?? process.platform,
        detected: await detectAllAsync({ background: true }),
        mode: deps.platform === 'web' ? 'web' : 'desktop',
      };
    }

    case 'provider.save':
      return store.saveProvider(payload);
    case 'provider.model.add':
      addSelectedModel(store, payload);
      return { ok: true };
    case 'model.batch.preview':
      return manageModels(store, payload);
    case 'model.batch.apply':
      return manageModels(store, payload, true);
    case 'provider.delete':
      return { ok: true, ...store.deleteProvider(payload.id) };
    case 'provider.test':
      return testProvider(deps, payload);
    case 'provider.models':
      if (deps.platform === 'web' && payload.previewOnly === true) return { ok: false, message: '请在桌面端获取配置候选模型。' };
      return fetchProviderModels(deps, payload);
    case 'provider.balance':
      return providerBalance(store, payload);
    case 'provider.resetCooldown':
      deps.resetCooldowns?.();
      return { ok: true };

    /* ---------- 云端 ---------- */
    case 'localClients.scan':
    case 'localClients.restore': {
      if (deps.platform === 'web') return { ok: false, message: '请在电脑端检测与导入本地客户端配置' };
      return action === 'localClients.restore'
        ? restoreIgnoredLocalSource(store, String(payload.sourceId || ''), { gatewayUrl: deps.gatewayUrl() })
        : syncLocalClients(store, { force: true, gatewayUrl: deps.gatewayUrl() });
    }
    case 'cloud.catalog': {
      const data = payload.url && payload.url !== store.getSettings().catalogUrl
        ? await fetchCloudCatalog(payload.url, store)
        : payload.refresh ? await refreshCatalog(store) : await ensureCatalog(store);
      return { ok: true, ...data };
    }
    case 'cloud.import': {
      const items = payload.providers ?? [];
      const r = importCloudProviders(store, items);
      return { ok: true, added: r.added, merged: r.merged, count: r.providers.length };
    }
    case 'update.check': {
      try {
        return { ok: true, ...(await checkUpdate(deps.version ?? payload.current ?? '0.1.0', { platform: payload.platform, arch: payload.arch, source: payload.source, minimumVersion: payload.minimumVersion })) };
      } catch (e: any) {
        return { ok: false, message: String(e?.message ?? e), fallbackUrl: '', releaseUrl: GITHUB_RELEASE_PAGE };
      }
    }
    case 'account.scan':
      return { ok: true, accounts: getLocalClientsSnapshot(store).accounts };
    case 'account.import': {
      return { ok: false, message: '本机 API 配置已改为自动发现，请在“我的供应商”重新扫描。官方账号登录凭据不作为 API Key 导入。' };
    }

    /* ---------- Codex 增强 ---------- */
    case 'codex.diagnose':
      return diagnoseSessions();
    case 'codex.repairSessions':
      return { ok: false, message: '请使用历史会话中的批量修复，先预览范围后执行；旧版全库直接改写入口已停用。' };
    case 'codex.assets':
      return { ok: true, assets: await listCodexAssetsAsync() };
    case 'codex.toggleAsset':
      return toggleCodexAsset(payload.id, !!payload.enabled);
    case 'codex.readAgents':
      return { ok: true, text: readAgentsMd() };
    case 'codex.writeAgents':
      return writeAgentsMd(String(payload.text ?? ''));
    case 'codex.flags':
      return { ok: true, flags: readCodexFlags(), schema: CODEX_FLAGS };
    case 'inject.info': {
      const st = store.getSettings();
      const info = await desktopInfo(st.codexVersion);
      return { ok: true, info, scripts: injectScripts(store) };
    }
    case 'inject.status':
      return { ok: true, ...(await injectorStatus()) };
    case 'inject.run': {
      const st = store.getSettings();
      const info = await desktopInfo(st.codexVersion);
      if (info.version) store.saveSettings({ codexVersion: info.version });
      return launchAndInject(injectScripts(store));
    }
    case 'inject.saveScript': {
      const list = injectScripts(store);
      const s = payload.script;
      const i = list.findIndex((x) => x.id === s.id);
      if (i >= 0) list[i] = { ...list[i], ...s };
      else list.push({ id: 'inject:' + Date.now(), name: s.name || '自定义', code: s.code || '', enabled: true });
      store.saveSettings({ codexVersion: store.getSettings().codexVersion });
      writeInjectScripts(store, list);
      return { ok: true, scripts: list };
    }
    case 'inject.deleteScript': {
      const list = injectScripts(store).filter((x) => x.id !== payload.id);
      writeInjectScripts(store, list);
      return { ok: true, scripts: list };
    }
    case 'codex.setFlag':
      return writeCodexFlag(String(payload.key), String(payload.value));

    case 'group.save':
      return store.saveGroup(payload);
    case 'group.delete':
      store.deleteGroup(payload.id);
      return { ok: true };

    case 'settings.save':
      return saveSettingsAndRestart(deps, payload);

    case 'agent.detect':
      detectReset();
      return await detectAllAsync();
    case 'agent.diagnose':
      return diagnoseClient(deps, payload);
    case 'agent.test':
      return testClientConnection(deps, payload);
    case 'agent.test.cancel':
      return cancelClientConnectionTest(deps, payload);
    case 'agent.history.retry':
      if (deps.platform === 'web') return { ok: false, message: '请在电脑端处理客户端历史。' };
      return retryClientHistory(deps, payload);
    case 'agent.preview':
    case 'agent.parameters':
    case 'agent.connect': {
      try {
      const agentId = String(payload.agentId || '');
      let selectedFile: string | undefined;
      if (agentId === 'claude-desktop' && action !== 'agent.parameters') {
        const resolution = resolveClaudeDesktopConfig();
        const current = store.listAgents()['claude-desktop'];
        const bound = current?.connected && !current.pendingReapply && current.configPath;
        const choice = payload.claudeLocation;
        if (deps.platform === 'web' && (choice !== undefined || resolution.status === 'ambiguous'))
          return { ok: false, message: '请在云桥电脑端核对并选择 Claude 配置目录。' };
        if (resolution.status === 'ambiguous') {
          // Only the host can enumerate paths. Never join a renderer-supplied path
          // to an installation root, or fall back to another install on disappearance.
          const locations = resolution.candidates.filter(c => c.safe && c.existing).map(c => {
            const file = claudeDesktopConfigFiles(c.root)[0];
            return { id: digest(file), file, source: c.source, root: c.root };
          });
          const selected = locations.find(item => choice === undefined
            ? bound && compareClientFilePath(bound) === compareClientFilePath(item.file) : choice === item.id);
          if (!selected) return { ok: false, message: '发现多个 Claude 桌面配置目录。请选择实际使用的版本，再预览配置。',
            ...(action === 'agent.preview' ? { claudeLocations: locations.map(({ id, source, root }) => ({ id, source, root })) } : {}) };
          if (bound && compareClientFilePath(bound) !== compareClientFilePath(selected.file))
            return { ok: false, message: '另一个 Claude 目录仍在使用云桥配置。请先恢复该目录，再接入其他版本。' };
          if (action === 'agent.connect' && (typeof payload.revision !== 'string' || !payload.revision))
            return { ok: false, message: '请先预览并确认所选 Claude 配置目录。' };
          selectedFile = selected.file;
        } else if (choice !== undefined) {
          return { ok: false, message: 'Claude 配置目录已变化，请重新打开配置向导并预览。' };
        }
      }
      const adapter = getAdapter(agentId, selectedFile);
      if (!adapter) return { ok: false, message: '未知客户端' };
      if (adapter.support === 'unsupported') return { ok: false, message: adapter.supportNote, files: [], warnings: [] };
      const sharedCodex = adapter.id === 'codex-cli' || adapter.id === 'chatgpt-desktop';
      if (sharedCodex && action !== 'agent.parameters') {
        const recovered = await recoverClientHistory(deps);
        if (!recovered.ok) return { ...recovered, files: [], warnings: [] };
      }
      const desktopDetection = adapter.id === 'chatgpt-desktop'
        ? await detectDesktopAsync(store.readExtra<any>('extensions.json', {})?.connection?.exePath, action === 'agent.connect')
          .catch(() => ({ installed: false, supportsCodexConfig: false, evidence: [] }))
        : undefined;
      const authMode = payload.authMode || 'api';
      if (!['api', 'coexist'].includes(authMode) || (authMode === 'coexist' && !sharedCodex)) return { ok: false, message: '此客户端不支持所选账号模式' };
      if (action === 'agent.parameters' && authMode === 'coexist') return { ok: false, message: '共存模式请通过配置向导应用；官方登录由原客户端使用，不导出登录凭据。' };
      const coexist = authMode === 'coexist' ? getCoexistCatalog(store) : undefined;
      if (coexist && !coexist.officialModelCount) return { ok: false, message: coexist.warnings[0] || '请先在官方客户端登录并加载模型列表，再开启共存模式。' };
      if (coexist && !['127.0.0.1', '0.0.0.0', '::'].includes(store.getSettings().gatewayHost)) return { ok: false, message: '共存模式需要本机网关。请在系统设置中选择“仅本机”或“局域网”监听范围。' };
      const provider = sharedCodex && authMode === 'coexist' && payload.providerId === 'official' ? {
        id: 'official', name: 'ChatGPT 官方账号', format: 'openai-responses' as const, baseUrl: 'https://chatgpt.com/backend-api/codex',
        apiKeys: [], models: coexist!.models.filter(m => m.official).map(m => ({ id: m.upstreamModel, displayName: m.displayName, contextWindow: m.contextWindow })),
        enabled: true, priority: 0, createdAt: '', updatedAt: '',
      } : store.getProvider(String(payload.providerId || ''));
      if (!provider) return { ok: false, message: '请选择有效供应商' };
      if (payload.mode && !['gateway', 'direct'].includes(payload.mode)) return { ok: false, message: '不支持的接入模式' };
      const states = store.listAgents();
      const prior = states[adapter.id] || (sharedCodex ? states['codex-cli'] || states['chatgpt-desktop'] || states['codex-desktop'] : undefined);
      const configPath = sharedCodex ? adapter.configPaths()[0] : selectedFile ?? '';
      let historyProviderIds: readonly string[] | undefined;
      if (sharedCodex) {
        const snapshot = typeof payload.revision === 'string' ? historyProviderSnapshots.get(historyProviderSnapshotKey(deps, configPath, payload.revision)) : undefined;
        if (snapshot) { historyProviderIds = snapshot; rememberHistoryProviders(deps, configPath, payload.revision, snapshot); }
        else {
          try { const home = path.dirname(configPath); historyProviderIds = discoverHistoryProviderIds(readText(configPath), home, deps.historyContext?.sqliteHome || (process.env.AURORA_CLIENT_HOME ? home : process.env.CODEX_SQLITE_HOME || home)); }
          catch { historyProviderIds = []; }
        }
      }
      const context: ConnectContext = {
        provider, model: String(payload.model || provider.models[0]?.id || ''), modelMap: payload.modelMap,
        mode: payload.mode || 'gateway', gatewayUrl: deps.gatewayUrl(), token: store.getSettings().gatewayToken, globalProxy: store.getSettings().proxy,
        previousBackup: prior?.connected || prior?.pendingReapply ? prior.backupPath : undefined,
        expectedRevision: payload.revision,
        authMode, permissionMode: payload.permissionMode ?? 'preserve', skipOnboarding: payload.skipOnboarding ?? false,
        modelCatalogPath: path.join(store.dir, 'codex-model-catalog.json'),
        desktopDetection,
        historyProviderIds,
      };
      const reviewedConnectionRevision = sharedCodex ? clientConnectionRevision(deps) : '';
      const recoveryScope = () => digest(JSON.stringify([store.dir, configPath, adapter.id, prior?.backupPath,
        reviewedConnectionRevision, provider.id, context.model, context.modelMap, context.mode, authMode, context.permissionMode, context.skipOnboarding]));
      const recoveryToken = payload.backupRecoveryToken;
      const recoveryOffer = typeof recoveryToken === 'string' ? backupRecoveryOffers.get(recoveryToken) : undefined;
      const previousBackup = context.previousBackup;
      const recoveryBaseline = (rebuild: boolean) => configRecoveryRevision(sharedCodex ? 'codex-cli' : adapter.id,
        adapter.configPaths(), previousBackup, rebuild, !!context.skipOnboarding);
      const recoveryStillCurrent = () => !!recoveryOffer && recoveryBaseline(recoveryOffer.rebuild) === recoveryOffer.baseline;
      const offerRecovery = (rebuild: boolean) => {
        if (recoveryOffer || adapter.support !== 'automatic' || action === 'agent.parameters') return;
        const baseline = recoveryBaseline(rebuild);
        if (!baseline) return;
        const token = randomUUID();
        while (backupRecoveryOffers.size >= 128) backupRecoveryOffers.delete(backupRecoveryOffers.keys().next().value!);
        backupRecoveryOffers.set(token, { scope: recoveryScope(), baseline, rebuild });
        return token;
      };
      if (recoveryToken !== undefined) {
        if (action === 'agent.parameters' || !recoveryOffer || recoveryOffer.scope !== recoveryScope()
          || !recoveryStillCurrent() || (action === 'agent.connect' && (!recoveryOffer.revision || payload.revision !== recoveryOffer.revision))) return expiredRecovery();
        context.previousBackup = undefined;
        context.rebuildConfig = recoveryOffer.rebuild;
        if (adapter.id === 'copilot-cli') context.previousRegistryBackup = previousBackup;
      }
      let nativeCatalog = coexist?.nativeCatalog;
      let catalogPlan: PlannedFile | undefined;
      let compatibleModelSettings = false;
      let acceptedCatalogDowngrade = false;
      let validateCatalogPreview: (() => void) | undefined;
      if (sharedCodex && authMode === 'api' && context.mode === 'gateway' && action !== 'agent.parameters') {
        // A native catalog is optional. Missing metadata, busy/unreadable history or
        // an occupied catalog path must never prevent ordinary API configuration.
        compatibleModelSettings = true;
        const snapshot = action === 'agent.connect' && typeof payload.revision === 'string'
          ? gatewayCatalogSnapshots.get(historyProviderSnapshotKey(deps, configPath, payload.revision)) : undefined;
        try {
          // Keep a reviewed compatibility plan stable when the client exits or metadata appears.
          const candidate = snapshot?.enabled === false ? undefined : buildGatewayModelCatalog(provider);
          if (snapshot?.enabled) {
            // Only a verified optional-catalog change may reuse the original preview revision.
            // Payload choices, actual config bytes, provider state, catalog bytes and model
            // metadata must still describe exactly the plan the customer reviewed.
            validateCatalogPreview = () => {
              const original = snapshot.catalog;
              const live = buildGatewayModelCatalog(store.getProvider(provider.id)!);
              const current = original && live ? planned(original.path, serializeGatewayModelCatalog(live)) : undefined;
              if (!original || !current || clientConnectionRevision(deps) !== snapshot.connectionRevision
                || current.existed !== original.existed || digest(current.before) !== original.beforeDigest || digest(current.after) !== original.afterDigest
                || planRevision(codexPlan({ ...context, modelCatalogPath: original.path, gatewayModelCatalog: true })) !== snapshot.clientRevision
                || planRevision([current]) !== original.revision)
                throw new Error('配置或模型目录在预览后已变化，请重新预览再应用');
            };
            validateCatalogPreview();
          }
          if (candidate?.models.some(model => model.slug === `${provider.id}/${context.model}`)) {
            const configuration = readText(configPath);
            let compatibleHistory = false;
            try {
              const historyContext = clientHistoryContext(deps);
              // Starting a client after preview is harmless while current read-only
              // history evidence remains compatible. Otherwise use ordinary settings.
              if (!snapshot?.enabled) await assertClientsStopped(historyContext);
              compatibleHistory = readHistoryModelCoverage(configuration, historyContext.home, historyContext.sqliteHome, candidate, `${provider.id}/${context.model}`).safe;
            } catch { /* Optional history evidence selects the ordinary configuration path. */ }
            if (compatibleHistory) {
              catalogPlan = snapshot?.catalog ? planned(snapshot.catalog.path, serializeGatewayModelCatalog(candidate))
                : planGatewayModelCatalog(store.dir, candidate, configuration, { configPath, reuseManagedCurrent: !!context.previousBackup });
              nativeCatalog = candidate;
              context.modelCatalogPath = catalogPlan.path;
              context.gatewayModelCatalog = true;
              compatibleModelSettings = false;
            } else if (snapshot?.enabled) acceptedCatalogDowngrade = true;
          }
        } catch (error) {
          if (snapshot?.enabled) return { ok: false, message: String((error as Error).message) };
          // Keep the working configuration path and the selected root context limits.
        }
      }
      if (coexist) catalogPlan = planned(context.modelCatalogPath!, JSON.stringify(coexist.nativeCatalog, null, 2));
      const preview: ReturnType<typeof adapter.preview> & { history?: PreparedClientHistory['history'] } = adapter.preview(context);
      if (!preview.ok && action === 'agent.preview' && !recoveryOffer && adapter.support === 'automatic') {
        // Some adapters consult the previous manifest while planning. Retry only
        // in memory to distinguish a stale backup from a malformed live file.
        const alternate = previousBackup && !sharedCodex ? adapter.preview({ ...context, previousBackup: undefined, previousRegistryBackup: previousBackup }) : preview;
        const rebuild = alternate.canRebuildConfig === true;
        if (rebuild || alternate.ok) {
          const token = offerRecovery(rebuild);
          if (token) return { ...preview, canRebuildConfig: rebuild, backupRecoveryToken: token };
        }
      }
      const clientRevision = preview.revision;
      if (compatibleModelSettings) preview.warnings.push('本次未挂载云桥模型目录，客户端可能无法选择推理强度。配置仍可保存，已设定的模型窗口将按 90% 设置自动压缩阈值。可在 Codex 加载模型列表后完全退出客户端，再重新预览。');
      // 将目录内容和磁盘快照一起绑定到预览，防止目录独立修改后覆盖外部工作。
      if (catalogPlan && clientRevision) preview.revision = digest(JSON.stringify({ clientRevision, catalogRevision: planRevision([catalogPlan]) }));
      let history: PreparedClientHistory | undefined;
      if (sharedCodex && preview.ok && action !== 'agent.parameters') {
        // Quick setup never displays a history estimate. The post-write repair
        // still checks the live configuration, backs up and repairs as usual.
        const inspectHistory = action === 'agent.preview' && !(deps.platform !== 'web' && payload.quickSetup === true);
        const prepared = await prepareClientHistory(deps, codexPlan(context)[0].after, inspectHistory);
        history = prepared; preview.history = history.history;
        if (clientConnectionRevision(deps) !== reviewedConnectionRevision) return { ...preview, ok: false, message: '供应商或连接状态在检查期间已变化，请重新预览' };
        preview.revision = historyPreviewRevision(preview.revision, history, reviewedConnectionRevision);
      }
      if (recoveryOffer && preview.ok) {
        if (!recoveryStillCurrent()) return expiredRecovery();
        preview.revision = digest(JSON.stringify([preview.revision, recoveryToken, recoveryOffer.baseline]));
        if (action === 'agent.connect' && recoveryOffer.revision !== preview.revision) return expiredRecovery();
        if (action === 'agent.preview') recoveryOffer.revision = preview.revision;
        if (previousBackup) preview.warnings.push('保存时将另建当前配置的备份，保留旧备份文件。此后恢复本轮接入时，将还原到当前预览中的修改前配置。');
      }
      if (action === 'agent.preview' && sharedCodex && preview.ok && preview.revision) {
        rememberHistoryProviders(deps, configPath, preview.revision, context.historyProviderIds || []);
        if (authMode === 'api' && context.mode === 'gateway' && clientRevision) rememberGatewayCatalog(deps, configPath, preview.revision,
          { enabled: context.gatewayModelCatalog === true, clientRevision, connectionRevision: reviewedConnectionRevision,
            ...(catalogPlan ? { catalog: { path: catalogPlan.path, existed: catalogPlan.existed, beforeDigest: digest(catalogPlan.before),
              afterDigest: digest(catalogPlan.after), revision: planRevision([catalogPlan]) } } : {}) });
      }
      const offlineReminder = context.mode === 'gateway' && !deps.gatewayStatus().running
        ? '本地网关尚未运行。使用这份配置前，请在云桥中启动网关。' : '';
      if (preview.ok && offlineReminder) preview.warnings.push(offlineReminder);
      if (action === 'agent.preview' || !preview.ok) return preview;
      if (action === 'agent.parameters') return { ok: true, ...connectionParameters(context, adapter.protocol), script: exportEnvScript(context, adapter.protocol), note: adapter.supportNote };
      // Coexistence routes the user's existing official-account traffic through this gateway too.
      if (authMode === 'coexist' && offlineReminder) return { ok: false, message: '官方账号共存需要运行中的本地网关，请启动网关后再应用配置。' };
      if (context.expectedRevision && context.expectedRevision !== preview.revision && !acceptedCatalogDowngrade) return { ok: false, message: '配置或连接参数在预览后已变化，请重新预览再应用' };
      // The adapter independently checks only its client-file plan.
      context.expectedRevision = clientRevision;
      const catalogFile = context.modelCatalogPath!;
      if (history) {
        const files = codexPlan(context);
        if (planRevision(files) !== clientRevision) return { ok: false, message: '配置在检查历史期间已变化，请重新预览' };
        if (catalogPlan) files.push(catalogPlan);
        let result = await applyClientHistory(deps, {
          prepared: history, files, retryAgentId: deps.platform === 'web' ? undefined : agentId,
          revalidate: () => {
            if (recoveryOffer && !recoveryStillCurrent()) throw new Error('恢复点在预览后已变化，请重新预览');
            validateCatalogPreview?.();
            const liveCatalog = coexist ? getCoexistCatalog(store).nativeCatalog : nativeCatalog ? buildGatewayModelCatalog(store.getProvider(provider.id)!) : undefined;
            if (nativeCatalog && !coexist) {
              const historyContext = clientHistoryContext(deps);
              if (!liveCatalog || !readHistoryModelCoverage(readText(configPath), historyContext.home, historyContext.sqliteHome, liveCatalog, `${provider.id}/${context.model}`).safe)
                throw new Error('模型或历史预算在预览后变化，请重新预览');
            }
            const liveCatalogText = coexist ? JSON.stringify(liveCatalog, null, 2) : liveCatalog ? serializeGatewayModelCatalog(liveCatalog as NonNullable<ReturnType<typeof buildGatewayModelCatalog>>) : '';
            if (clientConnectionRevision(deps) !== reviewedConnectionRevision || planRevision(codexPlan(context)) !== clientRevision
              || (catalogPlan && (planRevision([planned(catalogFile, liveCatalogText)]) !== planRevision([catalogPlan]))))
              throw new Error('配置或模型目录在检查后已变化');
          },
          commit: () => {
            if (catalogPlan) atomicWrite(catalogFile, catalogPlan.after, { existed: catalogPlan.existed, content: catalogPlan.before });
            return adapter.connect(context);
          },
          states: result => CODEX_STATE_IDS.map(id => ({ id, connected: true, pendingReapply: false, lastRelay: undefined, providerId: provider.id, model: context.model,
            modelMap: context.modelMap, mode: context.mode, authMode, permissionMode: context.permissionMode, skipOnboarding: context.skipOnboarding,
            configPath: result.path, backupPath: result.backup })),
        });
        if (!result.ok && catalogPlan) {
          const appliedFiles = Array.isArray(result.appliedFiles) ? result.appliedFiles : undefined;
          const appliedClientFiles = appliedFiles?.filter(file => compareClientFilePath(file) !== compareClientFilePath(catalogPlan!.path));
          const clientConfigApplied = result.configApplied === true && (appliedFiles === undefined
            || appliedClientFiles!.length > 0 || (result.pendingReapply === true && appliedFiles.length === 0));
          if (clientConfigApplied) result.message += ` 配套模型目录已保留：${catalogPlan.path}。`;
          else {
            const failed = cleanupUnappliedCatalog(catalogPlan);
            const reason = result.message.split(' 客户端配置可能已部分写入')[0];
            result = { ...result, configApplied: false, partialConfig: false, pendingReapply: false,
              appliedFiles: appliedClientFiles || [], rolledBack: failed.length === 0, recoveryRequired: false,
              message: `${reason} 客户端配置尚未写入。${failed.length ? `配套目录未能安全清理，请手动检查：${failed.join('、')}。` : '本次临时模型目录已清理。'}` };
          }
        }
        if (result.ok && recoveryOffer) backupRecoveryOffers.delete(recoveryToken);
        if (!result.ok && result.canRebaseConfigBackup === true && 'rolledBack' in result && result.rolledBack && !result.recoveryRequired
          && !recoveryOffer && prior?.backupPath && context.previousBackup && typeof payload.revision === 'string') {
          const token = offerRecovery(false);
          if (token) return { ...result, backupRecoveryToken: token };
        }
        if (result.ok && offlineReminder) result.message += ' ' + offlineReminder;
        return result;
      }
      let catalogBefore: ClientFileSnapshot[];
      try {
        const allowedPaths = new Set(adapter.configPaths().map(file => path.resolve(file)));
        const plannedPaths = preview.files.map(file => file.path);
        if (plannedPaths.some(file => !allowedPaths.has(path.resolve(file)))) throw new Error('客户端预览包含未知配置位置');
        catalogBefore = coexist ? snapshotClientFiles([catalogFile]) : [];
      } catch { return { ok: false, message: '无法安全读取本次操作前的配置，未应用连接。请检查客户端配置与云桥数据目录权限。' }; }
      const catalogExpected = coexist ? new Map([[catalogFile, { existed: true, hash: digest(JSON.stringify(coexist.nativeCatalog, null, 2)) }]]) : new Map<string, ClientFileExpected>();
      if (coexist) {
        try { store.writeExtra('codex-model-catalog.json', coexist.nativeCatalog); }
        catch { return clientPrewriteFailure(catalogBefore, catalogExpected, prior?.backupPath, '无法保存共存模型目录'); }
      }
      const result = adapter.connect(context);
      if (!result.ok && !result.configApplied && !result.backup && previousBackup && !recoveryOffer && typeof payload.revision === 'string') {
        const token = offerRecovery(false);
        if (token) return { ...result, backupRecoveryToken: token };
      }
      if (coexist && !result.ok) {
        if (result.configApplied === true) return { ...result, message: `${result.message} 配套模型目录已保留：${catalogFile}。` };
        const failed = rollbackClientFiles(catalogBefore, catalogExpected);
        if (failed.length) return { ...result, message: `${result.message}；模型目录无法自动回滚或已被其他程序修改，请手动检查：${failed.join('、')}` };
      }
      if (result.ok) {
        const ids = sharedCodex ? (['codex-cli', 'chatgpt-desktop', 'codex-desktop'] as const) : [adapter.id];
        try {
          // Old Claude Desktop conversations store role aliases. Reapplying the same provider
          // should preserve their routing even when the new menu default changes.
          const oldDesktop = adapter.id === 'claude-desktop' && prior?.providerId === provider.id ? prior : undefined;
          const modelMap = context.modelMap ?? (oldDesktop?.model ? {
            sonnet: oldDesktop.modelMap?.sonnet || oldDesktop.model,
            opus: oldDesktop.modelMap?.opus || oldDesktop.model,
            haiku: oldDesktop.modelMap?.haiku || oldDesktop.model,
          } : undefined);
          store.saveAgents(ids.map(id => ({ id, connected: true, pendingReapply: false, lastRelay: undefined, providerId: provider.id, model: context.model, modelMap, mode: context.mode, authMode, permissionMode: context.permissionMode, skipOnboarding: context.skipOnboarding, configPath: result.path, backupPath: result.backup })));
        } catch { return clientStateFailure(result.backup); }
        if (recoveryOffer) backupRecoveryOffers.delete(recoveryToken);
        if (offlineReminder) result.message += ' ' + offlineReminder;
      }
      return result;
      } catch { return { ok: false, message: '无法核验客户端配置或连接记录，未完成应用。请检查配置文件、磁盘空间和数据目录权限后重试。' }; }
    }
    case 'agent.disconnect': {
      const adapter = getAdapter(String(payload.agentId || ''));
      if (!adapter) return { ok: false, message: '未知客户端' };
      const sharedCodex = adapter.id === 'codex-cli' || adapter.id === 'chatgpt-desktop';
      if (sharedCodex) {
        const recovered = await recoverClientHistory(deps);
        if (!recovered.ok) return recovered;
      }
      const current = store.listAgents()[adapter.id];
      if (!current?.backupPath) return adapter.disconnect();
      if (sharedCodex) {
        try {
          const reviewedConnectionRevision = clientConnectionRevision(deps);
          const original = restorePlanSnapshot('codex-cli', current.backupPath, adapter.configPaths());
          const files = original.files;
          const history = await prepareClientHistory(deps, files[0].after, false, true);
          return await applyClientHistory(deps, {
              prepared: history, files,
              revalidate: () => {
                if (clientConnectionRevision(deps) !== reviewedConnectionRevision || restorePlanSnapshot('codex-cli', current.backupPath!, adapter.configPaths()).revision !== original.revision)
                  throw new Error('原始配置备份或当前配置已变化');
              },
              commit: () => ({ ...adapter.disconnect(current.backupPath), backup: current.backupPath }),
              states: () => CODEX_STATE_IDS.map(id => ({ id, connected: false, pendingReapply: false, backupPath: undefined })),
            });
        } catch { return { ok: false, message: '无法安全核验原配置和历史备份，当前连接保持不变。请检查备份目录与客户端配置。' }; }
      }
      const result = adapter.disconnect(current?.backupPath);
      if (result.ok) {
        const ids = adapter.id === 'codex-cli' || adapter.id === 'chatgpt-desktop' ? (['codex-cli', 'chatgpt-desktop', 'codex-desktop'] as const) : [adapter.id];
        try { store.saveAgents(ids.map(id => ({ id, connected: false, pendingReapply: false, backupPath: undefined }))); }
        catch { return clientStateFailure(current.backupPath); }
      }
      return result;
    }

    case 'plugin.save':
      return store.savePlugin(payload);
    case 'plugin.delete':
      store.deletePlugin(payload.id);
      return { ok: true };
    case 'plugin.sample':
      return SAMPLE_PLUGIN;

    case 'gateway.status':
      return deps.gatewayStatus();
    case 'gateway.url':
      return deps.gatewayUrl();
    case 'gateway.restart':
      await deps.restartGateway?.();
      return deps.gatewayStatus();

    case 'usage.recent': {
      const { records, unreadableFiles } = store.recentRequestsWithStatus(200, payload.days);
      if (unreadableFiles) throw new Error('请求日志无法完整读取。请检查数据目录的权限或磁盘状态后重试。');
      return records;
    }
    case 'usage.live':
      return activeRequests(store);
    case 'usage.codexLocal':
      return codexLocalUsageAsync(store.dir, payload?.days);
    case 'usage.summary': {
      const { records, unreadableFiles } = store.readUsageWithStatus(payload?.days ?? 14);
      const summary = summarizeUsage(records);
      return unreadableFiles
        ? { ...summary, readIncomplete: true, unreadableFiles, readWarning: '部分用量日志无法读取，当前统计不完整。请检查数据目录的权限或磁盘状态后重试。' }
        : summary;
    }
    case 'usage.today':
    case 'usage.yesterday': {
      const { day, records, unreadableFiles } = action === 'usage.today' ? store.readTodayUsage() : store.readYesterdayUsage();
      return {
        summary: {
          ...summarizeUsage(records, day),
          ...(unreadableFiles ? { readIncomplete: true, unreadableFiles, readWarning: '部分用量日志无法读取，当前统计不完整。请检查数据目录的权限或磁盘状态后重试。' } : {}),
        },
        recent: records.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)).slice(0, 200),
      };
    }

    case 'sessions.scan':
      return scanSessionsAsync();
    case 'sessions.read':
      return readSessionAsync(payload.path);
    case 'sessions.resume':
      return { command: resumeCommand(payload.summary) };
    case 'sessions.export': {
      const md = await exportSessionAsync({ summary: payload.summary, path: payload.path });
      return { ok: true, markdown: md };
    }

    default:
      return null;
  }
}






/* ------------------------------ 注入脚本存取 ------------------------------ */

const INJECT_FILE = 'inject-scripts.json';

function injectScripts(store: AuroraStore): Array<{ id: string; name: string; code: string; enabled: boolean }> {
  const saved = store.readExtra<Array<{ id: string; name: string; code: string; enabled: boolean }> | null>(INJECT_FILE, null);
  if (saved && Array.isArray(saved)) return saved;
  return BUILTIN_INJECT_SCRIPTS.map((s) => ({ ...s }));
}

function writeInjectScripts(store: AuroraStore, list: Array<{ id: string; name: string; code: string; enabled: boolean }>): void {
  store.writeExtra(INJECT_FILE, list);
}


