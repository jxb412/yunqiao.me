import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { generateChallenges } from '../../third_party/dubias/shared/challenge-browser.js';
import { decodeDetector } from '../../third_party/dubias/shared/detector-codec.js';
import { analyzeSharedOutputs, supportsSharedDetector } from '../../third_party/dubias/shared/shared-detector.js';
import { parseNumbers } from '../../third_party/dubias/shared/fingerprint-core.js';
import bytes from '../../third_party/dubias/data/shared_detector.bin';
import bank from '../../third_party/dubias/data/bank.json';
import { FINGERPRINT_ROUNDS } from './modelFingerprintPolicy.js';
import type { FingerprintScore } from './modelFingerprint.js';

// Check the entire packaged detector before inviting the caller to spend API credits.
if (createHash('sha256').update(bytes).digest('hex') !== '3910a6041914fdcee18b55bbd7e210a1d59164087365d81e934023549a8b0a82') {
  throw new Error('指纹参考数据校验失败');
}
const detector = decodeDetector(bytes);
if (!supportsSharedDetector(bank, detector)) throw new Error('指纹参考库版本不一致');
const reference = `dubias ${bank.built_at.slice(0, 10)} · ${bank.models.length} 个模型`;

/** Offline only. The worker receives benchmark replies and no API configuration. */
export function scoreFingerprint(outputs: { expected_count: number; text: string }[]): FingerprintScore {
  const seen = new Set<string>();
  const checks = outputs.map(({ text, expected_count }) => {
    const numbers: number[] = parseNumbers(text);
    const minimum = Math.max(80, Math.ceil(expected_count * 0.55));
    const signature = numbers.slice(0, 80).join(',');
    let error: string | undefined;
    if (numbers.length < minimum) error = '有效数字不足，未计入排名。';
    else if (new Set(numbers.slice(0, expected_count)).size < 10) error = '数字过度重复，未计入排名。';
    else if (seen.has(signature)) error = '与其他轮的回复重复，未计入排名。';
    else seen.add(signature);
    return { parsed: numbers.length, accepted: !error, error };
  });
  const valid = outputs.filter((_, i) => checks[i].accepted);
  const base = { reference, checks, matches: [] };
  if (!valid.length) return { ...base, decision: 'unscorable', message: '没有足够的有效数字样本，无法比对。' };
  const result = analyzeSharedOutputs(valid, bank, detector, { allowPartial: true });
  if (!result.results.length || result.decision === 'not_model') {
    return { ...base, decision: 'unknown', message: '数字序列与参考样本的分布特征不同，无法可靠判断。' };
  }
  const partial = valid.length !== FINGERPRINT_ROUNDS;
  return {
    reference, checks,
    decision: partial ? 'partial' : 'scored',
    message: partial ? '仅根据部分样本排序，请谨慎解读。' : '仅对参考库内的候选模型排序，未收录的模型也可能得到较高分。',
    matches: result.results.slice(0, 3).map(m => ({
      id: m.model, name: m.display_name, family: m.family_name, score: m.score,
      ...(m.probability != null && !partial ? { probability: m.probability } : {}),
    })),
  };
}

if (parentPort) {
  const port = parentPort;
  const challenges = generateChallenges(FINGERPRINT_ROUNDS);
  port.once('message', (texts: string[]) => {
    if (!Array.isArray(texts) || texts.length > FINGERPRINT_ROUNDS || texts.some(s => typeof s !== 'string' || s.length > 32_768)) {
      throw new Error('无效的指纹样本');
    }
    port.postMessage(scoreFingerprint(texts.map((text, i) => ({ expected_count: challenges[i].expected_count, text }))));
    port.close();
  });
  port.postMessage(challenges);
}
