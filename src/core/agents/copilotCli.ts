import path from 'node:path';
import { applyEdits, modify, parseTree, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import { jsonObject, matchesInstalledFile, restorePlanSnapshot, plannedJson, snapshotConfigText, type PlannedFile } from './configFiles.js';
import { isValidContextWindow } from '../modelContext.js';
import { ConfigFormatError, mergeConfigFile } from './configMerge.js';
import type { ProviderModel } from '../store/types.js';

export function copilotCliPaths(home: string, environment: NodeJS.ProcessEnv): [string, string] {
  const dir = path.resolve(environment.COPILOT_HOME || path.join(home, '.copilot'));
  return [path.resolve(environment.COPILOT_PROVIDERS_CONFIG || path.join(dir, 'providers.json')), path.join(dir, 'settings.json')];
}

function registryEntries(registry: Record<string, unknown>, key: 'providers' | 'models'): Record<string, unknown>[] {
  const value = registry[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row)))
    throw new ConfigFormatError(`Copilot CLI 的 ${key} 必须是对象数组，请先检查现有模型配置`);
  return value;
}

function availableProviderName(registry: Record<string, unknown>): string {
  const used = new Set([...registryEntries(registry, 'providers').map(p => p.name), ...registryEntries(registry, 'models').map(m => m.provider)]);
  let name = 'yunqiao', suffix = 2;
  while (used.has(name)) name = `yunqiao-${suffix++}`;
  return name;
}

// This adapter appends its provider and model as the final
// pair. Only inspect these positions after verifying the entire installed file.
// The original backup may itself contain a managed pair after a new baseline.
function installedPairName(providers: Record<string, unknown>[], models: Record<string, unknown>[]): string | undefined {
  const provider = providers.at(-1), model = models.at(-1);
  const name = provider?.name;
  if (!provider || !model || typeof name !== 'string' || !/^yunqiao(?:-(?:[2-9]|[1-9]\d+))?$/.test(name)
    || provider.type !== 'openai' || provider.wireApi !== 'completions' || typeof provider.baseUrl !== 'string'
    || model.provider !== name || model.id !== 'selected' || typeof model.wireModel !== 'string' || typeof model.modelId !== 'string'
    || providers.some(row => row !== provider && row.name === name) || models.some(row => row !== model && row.provider === name)) return;
  return name;
}

/** Copilot reads settings as JSONC, with the last occurrence of a key taking precedence. */
function selectModel(file: Pick<PlannedFile, 'before' | 'existed' | 'path'>, model: string): string {
  if (!file.existed) return JSON.stringify({ model }, null, 2) + '\n';
  const bom = file.before.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = file.before.slice(bom.length), errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length || root?.type !== 'object') throw new ConfigFormatError(`Copilot CLI 设置不是有效的 JSONC 对象，已停止写入：${file.path}`);
  const current = root.children?.findLast(property => property.children?.[0].value === 'model')?.children?.[1];
  if (current) {
    if (current.value === model) return file.before;
    return bom + text.slice(0, current.offset) + JSON.stringify(model) + text.slice(current.offset + current.length);
  }
  const indent = /^([ \t]+)"/m.exec(text)?.[1];
  const formattingOptions = { insertSpaces: !indent?.includes('\t'), tabSize: indent?.length || 2, eol: text.includes('\r\n') ? '\r\n' : '\n' };
  return bom + applyEdits(text, modify(text, ['model'], model, { formattingOptions }));
}

export function copilotCliPlan(paths: [string, string], endpoint: { baseUrl: string; apiKey: string; model: string }, model: ProviderModel,
  backup?: string, rebuild?: boolean, previousRegistryBackup?: string): PlannedFile[] {
  const [registryPath, settingsPath] = paths;
  if (path.relative(registryPath, settingsPath) === '') throw new Error('Copilot CLI 的模型目录和 settings.json 不能使用同一个文件');
  const registryFile = snapshotConfigText(registryPath), settingsFile = snapshotConfigText(settingsPath);
  let verifiedRegistry = false;
  if (backup) {
    const file = restorePlanSnapshot('copilot-cli', backup, paths).files.find(file => file.path === registryPath);
    if (!file) throw new Error('缺少 Copilot CLI 首次接入前的模型配置备份');
    if (!registryFile.existed || registryFile.before !== file.before) throw new Error('Copilot CLI 模型配置已变化，请重新预览');
    verifiedRegistry = true;
  } else if (previousRegistryBackup && registryFile.existed) {
    // A reviewed rebase permits settings.json to have changed. A changed
    // registry or a missing manifest provides no proof of provider ownership.
    try { verifiedRegistry = matchesInstalledFile('copilot-cli', previousRegistryBackup, paths, registryFile); }
    catch { /* Preserve every existing entry and allocate a free name. */ }
  }
  let name = '';
  const plannedRegistry = mergeConfigFile(registryFile, rebuild, input => {
    const registry = jsonObject(registryPath, input);
    const providers = registryEntries(registry, 'providers'), models = registryEntries(registry, 'models');
    const reuse = verifiedRegistry ? installedPairName(providers, models) : undefined;
    name = reuse ?? availableProviderName(registry);
    registry.providers = [...(reuse ? providers.slice(0, -1) : providers), {
      name, type: 'openai', wireApi: 'completions', baseUrl: endpoint.baseUrl, ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
    }];
    const context = model.contextWindow, output = model.maxOutput;
    const hasContext = isValidContextWindow(context), hasOutput = isValidContextWindow(output);
    registry.models = [...(reuse ? models.slice(0, -1) : models), {
      provider: name, id: 'selected', name: model.displayName || model.id, wireModel: endpoint.model, modelId: model.id,
      ...(hasContext ? { maxContextWindowTokens: context } : {}),
      ...(hasOutput ? { maxOutputTokens: output } : {}),
      ...(hasContext && hasOutput && context > output ? { maxPromptTokens: context - output } : {}),
    }];
    return plannedJson(input, registry);
  });
  return [plannedRegistry, mergeConfigFile(settingsFile, rebuild, input => ({ ...input, after: selectModel(input, `${name}/selected`) }))];
}
