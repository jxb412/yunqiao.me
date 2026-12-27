import { createHash, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { AuroraStore, Provider } from '../store/index.js';
import { configuredProviderKeys } from '../providerCredentials.js';
import { isValidContextWindow } from '../modelContext.js';

const file = 'codex-compaction.json';
export interface CompactRule {
  sourceId: string;
  sourceModel: string;
  targetId: string;
  targetModel: string;
}
export interface CompactionSettings extends Partial<CompactRule> {
  reportedUsage: boolean;
  enabled: boolean;
  warning?: string;
  generation?: string;
  last?: { at: string; message: string };
}
interface SavedSettings extends CompactionSettings { binding?: string }
const outcomes = new WeakMap<AuroraStore, NonNullable<CompactionSettings['last']>>();
export function noteCompaction(store: AuroraStore, message: string) {
  outcomes.set(store, { at: new Date().toISOString(), message });
}

function binding(store: AuroraStore, rule: Partial<CompactRule>) {
  const checked = (id?: string, model?: string) => {
    const p = id && store.getProvider(id);
    if (!p || !p.enabled || p.official || p.id === 'official' || !p.models.some(m => m.id === model) ||
        !configuredProviderKeys(p).length) return;
    return [id, model, p.format, p.baseUrl, p.proxy || store.getSettings().proxy || ''];
  };
  const source = checked(rule.sourceId, rule.sourceModel), target = checked(rule.targetId, rule.targetModel);
  if (!source || !target) return;
  return createHash('sha256').update(JSON.stringify([source, target])).digest('hex');
}

/** Machine-local opt-in. Importing a provider backup cannot enable cross-provider transfers. */
export function compactionSettings(store: AuroraStore): CompactionSettings {
  const saved = store.readExtra<SavedSettings | null>(file, null);
  const result: CompactionSettings = { enabled: false, reportedUsage: saved?.reportedUsage === true, last: outcomes.get(store) };
  if (saved?.enabled !== true) return result;
  const { sourceId, sourceModel, targetId, targetModel } = saved;
  const rule = { sourceId, sourceModel, targetId, targetModel };
  if (!Object.values(rule).every(value => typeof value === 'string' && value)) return result;
  if (!saved.binding || typeof saved.generation !== 'string' || !saved.generation || binding(store, rule) !== saved.binding) {
    return { ...result, ...rule, warning: '原模型、压缩模型或连接地址已变更，跨模型压缩已暂停。请核对后重新保存。' };
  }
  return { ...result, ...rule, generation: saved.generation, enabled: true };
}

export function saveCompactionSettings(store: AuroraStore, payload: any): CompactionSettings {
  if (typeof payload?.enabled !== 'boolean' || (payload.reportedUsage !== undefined && typeof payload.reportedUsage !== 'boolean')) {
    throw new Error('请选择是否启用压缩。');
  }
  const config: SavedSettings = { enabled: payload.enabled, reportedUsage: payload.reportedUsage === true };
  if (config.enabled) {
    if (payload.confirmed !== true) throw new Error('请先确认压缩模型可以接收会话内容。');
    const { sourceId, sourceModel, targetId, targetModel } = payload;
    const rule = { sourceId, sourceModel, targetId, targetModel };
    if (!Object.values(rule).every(value => typeof value === 'string' && value.trim())) throw new Error('请选择原模型和压缩模型。');
    if (sourceId === targetId && sourceModel === targetModel) throw new Error('请选择不同的压缩模型。');
    store.providers.invalidate();
    const digest = binding(store, rule);
    if (!digest) throw new Error('请检查所选模型、供应商启用状态和可用密钥。');
    const target = store.getProvider(targetId)!;
    if (payload.targetUrl !== undefined && payload.targetUrl !== target.baseUrl) throw new Error('压缩地址已变化，请刷新后重新选择。');
    if (payload.sourceUrl !== undefined && payload.sourceUrl !== store.getProvider(sourceId)?.baseUrl) throw new Error('原供应商地址已变化，请刷新后重新选择。');
    Object.assign(config, rule, { binding: digest, generation: randomUUID() });
  }
  store.writeExtra(file, config);
  outcomes.delete(store);
  return compactionSettings(store);
}

export function reasoningHeader(upstream: IncomingHttpHeaders, originator: unknown, enabled: boolean) {
  // Codex checks header presence, so never use a synthetic false value.
  if (upstream['x-reasoning-included'] !== undefined) return true;
  return enabled && typeof originator === 'string' && /^(?:codex desktop|codex_work_desktop|codex_cli_rs|codex_exec)$/i.test(originator.trim());
}

export function compactionWindow(provider: Provider, model: string) {
  const window = provider.models.find(m => m.id === model)?.contextWindow;
  // The source's 90% trigger is not a second cap on the destination's input + output.
  return isValidContextWindow(window) ? window : undefined;
}
