import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AuroraStore, Provider, ProviderModel } from './store/index.js';
import { configuredProviderKeys } from './providerCredentials.js';
import { openUpstream, readAll } from './gateway/upstream.js';
import { buildUpstreamHttp, createDecoder, lowestOutputLimit, parseUpstreamJson } from './protocol/index.js';
import type { IRRequest, ProtocolName } from './types.js';
import { SseParser, tokenCount } from './util.js';
import { FINGERPRINT_ERRORS, FINGERPRINT_MAX_TOKENS, FINGERPRINT_ROUNDS, FINGERPRINT_TIMEOUT_MS, fingerprintEfforts } from './modelFingerprintPolicy.js';

type Check = { parsed: number; accepted: boolean; error?: string };
type Match = { id: string; name: string; family: string; score: number; probability?: number };
type Challenge = { expected_count: number; prompt: string };
type Counters = { inputTokens?: number; outputTokens?: number; reasoningTokens?: number };
type Sample = Check & Counters & { expected: number; latencyMs: number };
export interface FingerprintScore {
  reference: string;
  decision: 'scored' | 'partial' | 'unscorable' | 'unknown';
  message: string;
  matches: Match[];
  checks: Check[];
}
export interface ModelFingerprintResult extends Omit<FingerprintScore, 'checks'> {
  providerId: string;
  model: string;
  effort?: string;
  reportedModels: string[];
  samples: Sample[];
}

type Target = { provider: Provider; model: ProviderModel; effort?: IRRequest['reasoning']; keyId: string; key: string; proxy?: string };
const active = new Set<string>();
const { invalidTarget, unavailable } = FINGERPRINT_ERRORS;

function target(store: AuroraStore, payload: unknown): Target {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(FINGERPRINT_ERRORS.confirmation);
  const { confirmed, providerId, model: id, effort, providerUpdatedAt } = payload as Record<string, unknown>;
  if (confirmed !== true || typeof providerId !== 'string' || typeof id !== 'string') throw new Error(FINGERPRINT_ERRORS.confirmation);
  // The editor and a second app instance can change or revoke an API connection
  // while this modal is open. Do not reuse a stale, buffered provider snapshot.
  let provider: Provider | undefined;
  try {
    store.providers.invalidate();
    provider = store.getProvider(providerId);
  } catch { throw new Error(invalidTarget); }
  if (!provider?.enabled || provider.official || providerUpdatedAt !== undefined && provider.updatedAt !== providerUpdatedAt) throw new Error(invalidTarget);
  const model = provider.models.find(m => m.id === id);
  if (!model || !model.id.trim() || model.id.length > 400) throw new Error(invalidTarget);
  if (effort !== undefined && (typeof effort !== 'string' || !fingerprintEfforts(provider.format, model).includes(effort))) {
    throw new Error(FINGERPRINT_ERRORS.effort);
  }
  const keys = configuredProviderKeys(provider).filter(k => !k.cooldownUntil || Date.parse(k.cooldownUntil) <= Date.now());
  const slot = keys.find(k => k.key.trim()) ?? keys[0];
  if (!slot) throw new Error(invalidTarget);
  return { provider, model, effort: effort as Target['effort'], keyId: slot.id, key: slot.key, proxy: provider.proxy || store.getSettings().proxy || undefined };
}

// Only a plausible public model slug may be shown. Never return raw replies, upstream
// error details, tool input, headers, or credentials echoed into the model field.
function reportedModel(raw: unknown, target: Target) {
  if (typeof raw !== 'string' || raw.length > 128 || !/^[\p{L}\d][\p{L}\d._:+-]*(?:\/[\p{L}\d][\p{L}\d._:+-]*)?$/u.test(raw)
    || /\.\.|:\/|(?:^|\/)(?:sk-|sess-|gh[opsu]_|github_pat_|eyJ)|[a-f\d]{32,}/i.test(raw)) return;
  const secrets = [...target.provider.apiKeys.map(k => k.key), ...Object.values(target.provider.headers ?? {})];
  if (secrets.some(s => typeof s === 'string' && s.trim().split(/\s+/).some(part => part && raw.includes(part)))) return;
  return raw;
}

function usage(raw: any, format: ProtocolName): Counters {
  const u = raw?.usage ?? raw?.usageMetadata;
  if (!u) return {};
  let input = tokenCount(u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount);
  const output = tokenCount(u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount);
  const reasoning = tokenCount(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens
    ?? u.reasoning_tokens ?? u.thoughtsTokenCount);
  if (format === 'anthropic' && input !== undefined) input += (tokenCount(u.cache_read_input_tokens) ?? 0) + (tokenCount(u.cache_creation_input_tokens) ?? 0);
  return {
    ...(input !== undefined && { inputTokens: input }), ...(output !== undefined && { outputTokens: output }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

function parseReply(raw: string, format: ProtocolName, stream: boolean) {
  const counts: Counters = {};
  let text = '', model: unknown, incomplete = false;
  if (stream || /^(event|data):/.test(raw.trimStart())) {
    const decoder = createDecoder(format);
    let terminal = false;
    for (const frame of new SseParser().push(raw + '\n\n')) {
      if (!frame.data) continue;
      if (decoder.isDone(frame.data)) {
        if (format === 'openai-chat') terminal = true;
        continue;
      }
      const event = JSON.parse(frame.data);
      const payload = event.response ?? event.message ?? event;
      if (payload.error || event.error || event.type === 'response.failed' || event.type === 'response.cancelled') throw new Error();
      if (event.type === 'response.completed' && payload.status != null && payload.status !== 'completed') incomplete = true;
      model = payload.model ?? payload.modelVersion ?? model;
      Object.assign(counts, usage(payload, format));
      for (const part of decoder.decode(frame) ?? []) {
        if (part.type === 'text_delta') text += part.text;
        if (part.type === 'error' || part.type === 'tool_start') throw new Error();
        if (part.type === 'stop') {
          terminal = true;
          incomplete ||= part.stopReason === 'max_tokens' || part.stopReason === 'content_filter' || part.stopReason === 'error';
        }
      }
    }
    if (!terminal) throw new Error();
  } else {
    const json = JSON.parse(raw);
    const result = parseUpstreamJson(format, json);
    if (result.blocks.some(b => b.type === 'tool_use')) throw new Error();
    text = result.blocks.map(b => b.type === 'text' ? b.text : '').join('');
    model = result.model;
    incomplete = result.stopReason === 'max_tokens' || result.stopReason === 'content_filter' || result.stopReason === 'error'
      || format === 'openai-responses' && json.status != null && json.status !== 'completed'
      || format === 'openai-chat' && json.choices[0]?.finish_reason === 'content_filter'
      || format === 'anthropic' && ['refusal', 'pause_turn'].includes(json.stop_reason)
      || format === 'gemini' && json.candidates[0]?.finishReason != null && json.candidates[0].finishReason !== 'STOP';
    Object.assign(counts, usage(json, format));
  }
  if (text.length > 32_768) throw new Error();
  if (format !== 'gemini' && counts.outputTokens !== undefined && (counts.reasoningTokens ?? 0) > counts.outputTokens) delete counts.reasoningTokens;
  return { counts, model, text, incomplete };
}

async function sample(target: Target, challenge: Challenge) {
  const { provider, model, effort, key, proxy } = target;
  const started = Date.now();
  const row: Sample = { expected: challenge.expected_count, accepted: false, parsed: 0, latencyMs: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FINGERPRINT_TIMEOUT_MS);
  let text = '', reported: string | undefined;
  try {
    const request: IRRequest = {
      model: model.id, system: '', messages: [{ role: 'user', blocks: [{ type: 'text', text: challenge.prompt }] }],
      tools: [], toolChoice: { type: 'auto' }, stream: provider.format === 'openai-responses', reasoning: effort,
      maxTokens: lowestOutputLimit(model.maxOutput, FINGERPRINT_MAX_TOKENS),
    };
    const http = buildUpstreamHttp(request, {
      model: model.id, baseUrl: provider.baseUrl, apiKey: key, format: provider.format,
      supportsThinking: model.capabilities?.thinking, thinkingField: model.thinkingField, extraHeaders: provider.headers,
    }, provider.format);
    const result = await openUpstream(http.url, { method: 'POST', headers: http.headers, body: http.body, proxy,
      timeoutMs: FINGERPRINT_TIMEOUT_MS, signal: controller.signal });
    if (result.status < 200 || result.status >= 300) {
      result.raw.destroy();
      row.error = `上游返回 HTTP ${result.status}，已停止后续采样。`;
    } else {
      const raw = await readAll(result.stream, 512 * 1024);
      const reply = parseReply(raw, provider.format, /^text\/event-stream/i.test(result.headers['content-type'] || ''));
      Object.assign(row, reply.counts);
      reported = reportedModel(reply.model, target);
      if (reply.incomplete) row.error = '回复未完成，已停止后续采样。';
      else if (!reply.text.trim()) row.error = '未收到有效正文，已停止后续采样。';
      else text = reply.text;
    }
  } catch {
    row.error = controller.signal.aborted ? '探测超时，已停止后续采样。' : '请求失败或响应无效，已停止后续采样。';
  } finally {
    clearTimeout(timer);
    row.latencyMs = Math.max(0, Date.now() - started);
  }
  return { row, text, reported };
}

function receive<T>(worker: Worker): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', done);
      worker.off('error', fail);
      worker.off('exit', fail);
    };
    const done = (result: T) => { cleanup(); resolve(result); };
    const fail = () => { cleanup(); reject(new Error(unavailable)); };
    const timer = setTimeout(fail, 12_000);
    worker.once('message', done);
    worker.once('error', fail);
    worker.once('exit', fail);
  });
}

export async function runModelFingerprint(store: AuroraStore, payload: unknown): Promise<ModelFingerprintResult> {
  if (active.has(store.dir)) throw new Error(FINGERPRINT_ERRORS.busy);
  const initial = target(store, payload);
  active.add(store.dir);
  let worker: Worker | undefined;
  try {
    try {
      worker = new Worker(path.join(__dirname, 'model-fingerprint-worker.cjs'), { env: {} });
    } catch { throw new Error(unavailable); }
    let alive = true;
    worker.on('error', () => { alive = false; });
    worker.on('exit', () => { alive = false; });
    const challenges = await receive<Challenge[]>(worker);
    if (!Array.isArray(challenges) || challenges.length !== FINGERPRINT_ROUNDS) throw new Error(unavailable);
    const samples: Sample[] = [], replies: string[] = [], reported = new Set<string>();
    for (const challenge of challenges) {
      if (!alive) throw new Error(unavailable);
      // Never switch keys, endpoints or proxy configuration during a confirmed probe.
      const current = target(store, payload);
      if (current.provider.updatedAt !== initial.provider.updatedAt || current.provider.baseUrl !== initial.provider.baseUrl
        || current.keyId !== initial.keyId || current.key !== initial.key || current.proxy !== initial.proxy) throw new Error(invalidTarget);
      const { row, text, reported: model } = await sample(initial, challenge);
      samples.push(row);
      replies.push(text);
      if (model) reported.add(model);
      if (row.error) break;
    }
    if (!alive) throw new Error(unavailable);
    const pending = receive<FingerprintScore>(worker);
    worker.postMessage(replies);
    const { checks, ...score } = await pending;
    for (const [index, row] of samples.entries()) if (!row.error) Object.assign(row, checks[index]);
    return { ...score, providerId: initial.provider.id, model: initial.model.id, effort: initial.effort,
      reportedModels: [...reported], samples };
  } finally {
    active.delete(store.dir);
    if (worker) await worker.terminate().catch(() => {});
  }
}
