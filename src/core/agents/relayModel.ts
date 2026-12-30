import type { Provider } from '../store/types.js';

/** Match the enabled supplier selected by the gateway's provider/model syntax. */
export function relayModelProvider(providers: Provider[], model: unknown): Provider | undefined {
  if (typeof model !== 'string' || model.startsWith('group/')) return;
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) return;
  const prefix = model.slice(0, slash), label = prefix.toLowerCase();
  return providers.find(p => p.enabled && (p.id === prefix || p.name.toLowerCase() === label || p.presetId?.toLowerCase() === label));
}
