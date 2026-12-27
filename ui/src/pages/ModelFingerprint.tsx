import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ModelFingerprintResult } from '../../../src/core/modelFingerprint';
import { FINGERPRINT_ERRORS, FINGERPRINT_MAX_TOKENS, FINGERPRINT_ROUNDS, FINGERPRINT_TIMEOUT_MS, fingerprintEfforts } from '../../../src/core/modelFingerprintPolicy';
import { Btn, Field, Ico, Modal } from '../components/ui';
import { call, PROTOCOL_TEXT, type AppState } from '../lib/api';

type Target = {
  providerId: string; providerUpdatedAt: string; name: string; host: string;
  model: string; effort?: string;
};

function hostOf(baseUrl: string) {
  try { return new URL(baseUrl).host; } catch { return ''; }
}

type Comparison = { name: string; model: string; effort: string; candidate: string; reasoning: string; rounds: number };

function comparison(target: Target, result: ModelFingerprintResult): Comparison {
  const valid = result.samples.filter(s => s.accepted);
  const reports = valid.flatMap(s => s.reasoningTokens === undefined ? [] : [s.reasoningTokens]);
  const candidate = result.decision === 'scored' || result.decision === 'partial' ? result.matches[0]?.name : undefined;
  return {
    name: target.name, model: target.model, effort: target.effort ?? '默认', rounds: valid.length,
    candidate: candidate ? candidate + (result.decision === 'partial' ? '（部分样本）' : '') : '未知',
    reasoning: reports.length
      ? Math.round(reports.reduce((sum, value) => sum + value, 0) / reports.length).toLocaleString() + (reports.length < valid.length ? '（部分上报）' : '')
      : '—',
  };
}

function ComparisonList({ rows, clear }: { rows: Comparison[]; clear: () => void }) {
  const [expanded, setExpanded] = useState(false);
  return <section style={{ marginTop: 15 }}>
    <div className="row wrap">
      <button type="button" className="btn sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? '收起对比' : '对比近期探测'}（{rows.length}）
      </button>
      <button type="button" className="text-button" onClick={clear}>清空对比</button>
    </div>
    {expanded && <>
      <div className="hint" style={{ marginTop: 8 }}>仅在当前页面保留最近 5 次，按有效轮次计算上游上报的平均推理 Token。未上报显示「—」。</div>
      <div style={{ overflowX: 'auto' }}>
        <table className="tbl" style={{ minWidth: 480 }}>
          <thead><tr><th>供应商 / 模型</th><th>请求档位</th><th>有效轮次</th><th>平均推理</th><th>首位候选</th></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={index}>
            <td>{row.name}<div className="hint">{row.model}</div></td>
            <td>{row.effort}</td><td>{row.rounds}</td><td>{row.reasoning}</td><td>{row.candidate}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </section>;
}

function Report({ result }: { result: ModelFingerprintResult }) {
  const samples = result.samples;
  const matches = result.decision === 'scored' || result.decision === 'partial' ? result.matches.slice(0, 3) : [];
  const label = { scored: '已完成比对', partial: '样本不完整', unscorable: '无法评分', unknown: '证据不足' };
  return <>
    <div className="kv" style={{ gridTemplateColumns: '90px minmax(0,1fr)', marginBottom: 14 }}>
      <span className="k">上游自报模型</span>
      <span className="mono">{result.reportedModels.join('、') || '未提供'}</span>
      <span className="k">本地比对</span>
      <div role="status"><b>{label[result.decision]}</b> · {result.message}</div>
    </div>
    {matches.length > 0 && <section className="card" style={{ padding: 14, marginBottom: 14 }} aria-label="候选模型">
      <div className="row wrap"><b>参考库中较接近的模型</b><span className="hint">分数越高越接近</span></div>
      {matches.map((match, index) => <div className="list-row" key={match.id}>
        <span className="chip">{index + 1}</span>
        <div className="grow">{match.name} <span className="hint">{match.family}</span></div>
        <span className="mono">{match.score.toFixed(3)}</span>
      </div>)}
    </section>}
    <div className="hint">离线参考库 · {result.reference}。相似分数不代表真实性概率，也无法证明模型身份或实际推理档位。</div>
    {!!samples.length && <details style={{ marginTop: 16 }} open={result.decision !== 'scored'}>
      <summary style={{ cursor: 'pointer' }}>采样详情 · {samples.filter(s => s.accepted).length} / {samples.length} 轮有效</summary>
      {samples.map((sample, index) => <div key={index} style={{ marginTop: 12, lineHeight: 1.7 }}>
        <div className="row wrap">
          <span>第 {index + 1} 轮</span><span className={sample.accepted ? 'chip ok' : 'chip'}>{sample.accepted ? '有效' : '未计入'}</span>
          <span>解析 {sample.parsed} / {sample.expected} 个整数</span><span>{sample.latencyMs} ms</span>
        </div>
        {sample.error && <div>{sample.error}</div>}
        <div className="hint">上游上报 Token · 输入 {sample.inputTokens ?? '—'} · 输出 {sample.outputTokens ?? '—'} · 推理 {sample.reasoningTokens ?? '—'}</div>
      </div>)}
    </details>}
  </>;
}

export function ModelFingerprint({ state }: { state: AppState }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [providerId, setProviderId] = useState('');
  const [modelId, setModelId] = useState('');
  const [effort, setEffort] = useState('');
  const [target, setTarget] = useState<Target>();
  const [result, setResult] = useState<ModelFingerprintResult>();
  const [rows, setRows] = useState<Comparison[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  if (!window.aurora) return null;
  const trigger = <Btn onClick={() => setOpen(true)}><Ico name="search" size={14} />{busy ? '模型探测中…' : '模型指纹探测'}</Btn>;
  if (!open) return trigger;

  const keyword = query.trim().toLowerCase();
  const available = state.providers.filter(p => p.enabled && !p.official && p.models.length);
  const choices = available.map(p => ({
    provider: p,
    models: p.name.toLowerCase().includes(keyword) ? p.models
      : p.models.filter(m => `${m.id} ${m.displayName || ''}`.toLowerCase().includes(keyword)),
  })).filter(p => p.models.length);
  const selected = choices.find(p => p.provider.id === providerId) ?? choices[0];
  const provider = selected?.provider;
  const model = selected?.models.find(m => m.id === modelId) ?? selected?.models[0];
  const levels = provider && model ? fingerprintEfforts(provider.format, model) : [];
  const requested = levels.includes(effort) ? effort : '';
  const host = provider && hostOf(provider.baseUrl);
  const stale = target && (target.providerId !== provider?.id || target.providerUpdatedAt !== provider.updatedAt ||
    target.model !== model?.id || target.host !== host || target.effort !== (requested || undefined));
  const review = () => {
    if (!provider || !model || !host) return;
    setTarget({ providerId: provider.id, providerUpdatedAt: provider.updatedAt, name: provider.name, host, model: model.id,
      ...(requested && { effort: requested }) });
  };
  const reset = () => { setTarget(undefined); setError(''); setResult(undefined); };
  const close = () => {
    if (!result && !inFlight.current) reset();
    setOpen(false);
  };
  const run = async () => {
    if (!target || stale || inFlight.current || result || error || !window.aurora) return;
    inFlight.current = true; setBusy(true);
    try {
      const response = await call<ModelFingerprintResult>('model.fingerprint', {
        providerId: target.providerId, providerUpdatedAt: target.providerUpdatedAt, model: target.model,
        ...(target.effort && { effort: target.effort }), confirmed: true,
      });
      if (response.providerId !== target.providerId || response.model !== target.model || response.effort !== target.effort) throw new Error();
      const row = comparison(target, response);
      setRows(previous => [row, ...previous.slice(0, 4)]);
      setResult(response);
    } catch (e) {
      const reason = e instanceof Error && Object.values(FINGERPRINT_ERRORS).includes(e.message) ? e.message : '请检查供应商、密钥和模型是否可用。';
      setError('探测未完成。' + reason + '已发出的请求仍可能计费。');
    } finally { inFlight.current = false; setBusy(false); }
  };

  return <>{trigger}{createPortal(
    <Modal title="模型指纹探测" onClose={close}
      sub="向选定的模型发送数字生成题，在本机将答案的分布与参考库比对。仅供排查，无法认证模型身份。"
      foot={<>
        <Btn onClick={close}>{busy ? '后台等待' : '关闭'}</Btn>
        {!target ? <Btn variant="primary" disabled={!model || !host} onClick={review}>核对请求</Btn>
          : !busy && <><Btn variant={result || error || stale ? 'primary' : 'default'} onClick={reset}>重新选择</Btn>
            {!result && !error && !stale && <Btn variant="primary" onClick={run}>确认并探测</Btn>}</>}
      </>}>
      <div style={{ overflowWrap: 'anywhere', lineHeight: 1.6 }}>
        {!target ? <>
          {!available.length ? <div className="notice">请先在「我的供应商」启用一家 API 供应商并添加模型。官方登录账号不参与探测。</div>
            : <>
              <Field label="搜索供应商或模型">
                <input className="input" type="search" aria-label="搜索供应商或模型" placeholder="输入供应商、模型 ID 或显示名称" value={query}
                  onChange={e => { setQuery(e.target.value); setProviderId(''); setModelId(''); setEffort(''); }} />
              </Field>
              {!model ? <div className="notice" role="status">没有匹配的模型，请修改搜索内容。</div>
                : <>
                  <div className="grid cols-2">
                    <Field label="供应商" hint={host || '地址无效，请在供应商设置中检查。'}>
                      <select className="select" aria-label="探测供应商" value={provider.id}
                        onChange={e => { setProviderId(e.target.value); setModelId(''); setEffort(''); }}>
                        {choices.map(({ provider: p }) => <option key={p.id} value={p.id}>{p.name} · {PROTOCOL_TEXT[p.format]}</option>)}
                      </select>
                    </Field>
                    <Field label="请求推理强度" hint={levels.length ? '部分模型可能不接受指定档位。' : '当前协议或模型只支持默认档位。'}>
                      <select className="select" aria-label="请求推理强度" value={requested} disabled={!levels.length}
                        onChange={e => setEffort(e.target.value)}>
                        <option value="">默认（不指定）</option>
                        {levels.map(level => <option key={level} value={level}>{level}</option>)}
                      </select>
                    </Field>
                  </div>
                  <Field label={`模型 · ${selected.models.length} 个匹配项`}>
                    <select className="select" aria-label="探测模型" value={model.id}
                      onChange={e => { setModelId(e.target.value); setEffort(''); }}>
                      {selected.models.map(m => <option key={m.id} value={m.id}>{m.id}{m.displayName && m.displayName !== m.id ? ` · ${m.displayName}` : ''}</option>)}
                    </select>
                  </Field>
                </>}
            </>}
        </> : <>
          <div className="kv" style={{ gridTemplateColumns: '90px minmax(0,1fr)', marginBottom: 14 }}>
            <span className="k">供应商</span><div>{target.name} · {target.host}</div>
            <span className="k">请求模型</span><div className="mono">{target.model}</div>
            <span className="k">请求推理强度</span><div>{target.effort ?? '默认（不指定）'}</div>
          </div>
          {result ? <Report result={result} />
            : error ? <div role="alert" className="notice warning">{error}</div>
            : busy ? <div role="status" className="notice">正在采样，最多 {FINGERPRINT_ROUNDS} 轮，每轮最长 {FINGERPRINT_TIMEOUT_MS / 1000} 秒。可在后台等待，停留在模型管理页并重新打开探测窗口即可查看结果。</div>
            : stale && <div role="alert" className="notice warning">供应商或模型已变化，请重新选择并核对。</div>}
        </>}
        {!!model && !busy && !result && !error && !stale && <div className="notice" style={{ marginBottom: 0 }}>
          只有点击「确认并探测」才会发送请求。最多 {FINGERPRINT_ROUNDS} 次，每次最多请求 {FINGERPRINT_MAX_TOKENS} 个输出 Token，供应商可能计费。只发送测试题，不发送你的对话。
        </div>}
        {rows.length > 0 && (result || !target) && <ComparisonList rows={rows} clear={() => setRows([])} />}
      </div>
    </Modal>, document.body)}</>;
}

export default ModelFingerprint;
