import path from 'node:path';
import { jsonObject, restorePlanSnapshot, planned, type PlannedFile } from './configFiles.js';
import { isValidContextWindow } from '../modelContext.js';
import type { ProviderModel } from '../store/types.js';

export function copilotCliPaths(home: string, environment: NodeJS.ProcessEnv): [string, string] {
  const dir = path.resolve(environment.COPILOT_HOME || path.join(home, '.copilot'));
  return [path.resolve(environment.COPILOT_PROVIDERS_CONFIG || path.join(dir, 'providers.json')), path.join(dir, 'settings.json')];
}

function registryEntries(registry: Record<string, unknown>, key: 'providers' | 'models'): Record<string, unknown>[] {
  const value = registry[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row)))
    throw new Error(`Copilot CLI 的 ${key} 必须是对象数组，请先检查现有模型配置`);
  return value;
}

function availableProviderName(registry: Record<string, unknown>): string {
  const used = new Set([...registryEntries(registry, 'providers').map(p => p.name), ...registryEntries(registry, 'models').map(m => m.provider)]);
  let name = 'yunqiao', suffix = 2;
  while (used.has(name)) name = `yunqiao-${suffix++}`;
  return name;
}

export function copilotCliPlan(paths: [string, string], endpoint: { baseUrl: string; apiKey: string; model: string }, model: ProviderModel, backup?: string): PlannedFile[] {
  const [registryPath, settingsPath] = paths;
  if (path.relative(registryPath, settingsPath) === '') throw new Error('Copilot CLI 的模型目录和 settings.json 不能使用同一个文件');
  const registryFile = planned(registryPath, ''), settingsFile = planned(settingsPath, '');
  const registry = jsonObject(registryPath, registryFile), settings = jsonObject(settingsPath, settingsFile);
  const providers = registryEntries(registry, 'providers'), models = registryEntries(registry, 'models');
  // Compute the same unused name on every switch, including when a user's own provider is named "yunqiao".
  let original = registry;
  if (backup) {
    const file = restorePlanSnapshot('copilot-cli', backup, paths).files.find(file => file.path === registryPath);
    if (!file) throw new Error('缺少 Copilot CLI 首次接入前的模型配置备份');
    original = jsonObject(registryPath, { before: file.after, existed: file.afterExisted });
  }
  const name = availableProviderName(original);
  registry.providers = [...providers.filter(provider => provider.name !== name), {
    name, type: 'openai', wireApi: 'completions', baseUrl: endpoint.baseUrl, ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
  }];
  const context = model.contextWindow, output = model.maxOutput;
  const hasContext = isValidContextWindow(context), hasOutput = isValidContextWindow(output);
  registry.models = [...models.filter(item => item.provider !== name), {
    provider: name, id: 'selected', name: model.displayName || model.id, wireModel: endpoint.model, modelId: model.id,
    ...(hasContext ? { maxContextWindowTokens: context } : {}),
    ...(hasOutput ? { maxOutputTokens: output } : {}),
    ...(hasContext && hasOutput && context > output ? { maxPromptTokens: context - output } : {}),
  }];
  settings.model = `${name}/selected`;
  return [{ ...registryFile, after: JSON.stringify(registry, null, 2) + '\n' }, { ...settingsFile, after: JSON.stringify(settings, null, 2) + '\n' }];
}
