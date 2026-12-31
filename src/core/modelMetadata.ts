import type { Provider, ProviderModel } from './store/types.js';
import type { ProviderPreset } from './presets/providers.js';
import { isValidContextWindow } from './modelContext.js';

/** A model name can describe different deployments even on different paths of the same host. */
export function matchingPreset(provider: Partial<Provider>, presets: ProviderPreset[]): ProviderPreset | undefined {
  if (!provider.presetId || !provider.baseUrl || !provider.format) return;
  const preset = presets.find(p => p.id === provider.presetId);
  if (!preset?.baseUrl || preset.format !== provider.format || preset.region === 'subscription') return;
  if (provider.baseUrl.trim().replace(/\/+$/, '') === preset.baseUrl.trim().replace(/\/+$/, '')) return preset;
}

/** Only copy verified limits and boolean capabilities. Pricing is specific to the customer's plan. */
export function fillModelMetadata(model: ProviderModel, source?: ProviderModel): ProviderModel {
  if (!source || source.id !== model.id) return model;
  let next = model;
  for (const field of ['contextWindow', 'maxOutput'] as const) {
    if (model[field] === undefined && isValidContextWindow(source[field])) next = { ...next, [field]: source[field] };
  }
  for (const field of ['tools', 'vision', 'thinking'] as const) {
    if (model.capabilities?.[field] === undefined && typeof source.capabilities?.[field] === 'boolean') {
      next = { ...next, capabilities: { ...next.capabilities, [field]: source.capabilities[field] } };
    }
  }
  return next;
}
