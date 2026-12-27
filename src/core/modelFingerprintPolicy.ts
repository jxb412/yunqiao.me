import { CODEX_REASONING_EFFORTS, type ProtocolName } from './types.js';
import type { ProviderModel } from './store/types.js';

export const FINGERPRINT_ROUNDS = 3;
export const FINGERPRINT_MAX_TOKENS = 4096;
export const FINGERPRINT_TIMEOUT_MS = 45_000;
export const FINGERPRINT_ERRORS = {
  confirmation: '请确认供应商、模型和采样费用。',
  invalidTarget: '供应商、模型或密钥已变更或不可用，请刷新后重新确认。',
  effort: '当前协议或模型不支持这一推理设置。',
  busy: '本机正在探测，请等待本轮完成。',
  unavailable: '本地模型指纹参考库无法加载，请检查程序文件。',
};

/** Offer only controls which the request encoder actually sends. */
export function fingerprintEfforts(format: ProtocolName, model: ProviderModel): readonly string[] {
  if (model.capabilities?.thinking === false || format === 'gemini') return [];
  if (format === 'anthropic') {
    const max = model.maxOutput || FINGERPRINT_MAX_TOKENS;
    return max > 2048 ? ['minimal', 'low'] : max > 1024 ? ['minimal'] : [];
  }
  if (format === 'openai-chat' && model.thinkingField && model.thinkingField !== 'reasoning_effort') return [];
  return CODEX_REASONING_EFFORTS;
}
