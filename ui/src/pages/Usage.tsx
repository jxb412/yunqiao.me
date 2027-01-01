import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { UsageRange } from '../../../src/core/codexLocalUsage';
import type { PageProps } from '../App';
import { Btn, Empty, Ico, Stat } from '../components/ui';
import { UsageRecord, UsageSummary, call, fmtCost, fmtNum, fmtTime } from '../lib/api';
import { CodexLocalUsagePanel } from './CodexLocalUsagePanel';

const ranges = ['today', 'yesterday', 7, 14, 30] as const;
const rangeKey = 'yunqiao.usage.range';
function initialRange(): UsageRange {
  try {
    const saved = localStorage.getItem(rangeKey);
    return ranges.find(value => String(value) === saved) ?? 14;
  } catch { return 14; }
}

// Local Codex scans are manual, except that a calendar rollover invalidates the
// displayed period. Recheck after sleep without polling or rescanning on each focus.
function useCalendarDay() {
  const [day, setDay] = useState(() => new Date().toDateString());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      clearTimeout(timer);
      if (document.hidden) return;
      const now = new Date();
      setDay(now.toDateString());
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = setTimeout(schedule, midnight.getTime() - now.getTime() + 100);
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', schedule); };
  }, []);
  return day;
}

export default function Usage({ state }: PageProps) {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [recent, setRecent] = useState<UsageRecord[]>([]);
  const [range, setRange] = useState<UsageRange>(initialRange);
  const calendarDay = useCalendarDay();
  const [local, setLocal] = useState(false);
  const [tab, setTab] = useState<'overview' | 'requests'>('overview');
  const [live, setLive] = useState<any[]>([]);
  const [summaryError, setSummaryError] = useState('');
  const [recentStatus, setRecentStatus] = useState<'pending' | 'incomplete' | 'ready'>('pending');
  const [liveError, setLiveError] = useState('');
  const loadSequence = useRef(0);
  const mounted = useRef(false);
  const summaryFlight = useRef<Promise<void> | null>(null);

  const load = useCallback((): Promise<void> => {
    if (summaryFlight.current) return summaryFlight.current;
    const sequence = ++loadSequence.current;
    const flight = (async () => {
      if (range === 'today' || range === 'yesterday') {
        try {
          const result = await call<{ summary: UsageSummary; recent: UsageRecord[] }>(`usage.${range}`);
          if (sequence === loadSequence.current) {
            setSummary(result.summary);
            setRecent(result.recent);
            setRecentStatus(result.summary.readIncomplete ? 'incomplete' : 'ready');
            setSummaryError(result.summary.readWarning || '');
          }
        } catch (error: any) {
          if (sequence === loadSequence.current) {
            setRecentStatus('incomplete');
            setSummaryError(`${range === 'today' ? '今日' : '昨日'}用量读取失败：${error.message || error}`);
          }
        }
        return;
      }
      const [sum, requests] = await Promise.allSettled([call<UsageSummary>('usage.summary', { days: range }), call<UsageRecord[]>('usage.recent', { days: range })]);
      if (!mounted.current || sequence !== loadSequence.current) return;
      if (sum.status === 'fulfilled') setSummary(sum.value);
      if (requests.status === 'fulfilled') { setRecent(requests.value); setRecentStatus('ready'); }
      else setRecentStatus('incomplete');
      setSummaryError([sum.status === 'rejected' ? `用量统计：${sum.reason?.message || '读取失败'}` : sum.value?.readWarning || '', requests.status === 'rejected' ? `请求日志：${requests.reason?.message || '读取失败'}` : ''].filter(Boolean).join('；'));
    })().finally(() => { if (summaryFlight.current === flight) summaryFlight.current = null; });
    summaryFlight.current = flight;
    return flight;
  }, [range]);

  useEffect(() => {
    if (local) return;
    mounted.current = true;
    setLive([]);
    setSummary(null);
    setRecent([]);
    setRecentStatus('pending');
    setSummaryError('');
    setLiveError('');
    void load();
    let alive = true, fetching = false;
    const poll = async () => { if (range === 'yesterday' || fetching || document.hidden) return; fetching = true; try { const r = await call<any[]>('usage.live'); if (alive) { setLive(r); setLiveError(''); } } catch (e: any) { if (alive) setLiveError(e.message); } finally { fetching = false; } };
    void poll();
    const liveTimer = range === 'yesterday' ? undefined : setInterval(poll, 1500);
    const refreshVisible = () => { if (!document.hidden) { void load(); void poll(); } };
    const summaryTimer = setInterval(() => { if (!document.hidden) void load(); }, 8000);
    const off = window.aurora?.onUsage(() => { if (!document.hidden) void load(); });
    document.addEventListener('visibilitychange', refreshVisible);
    return () => { alive = false; mounted.current = false; loadSequence.current++; summaryFlight.current = null; off?.(); clearInterval(liveTimer); clearInterval(summaryTimer); document.removeEventListener('visibilitychange', refreshVisible); };
  }, [load, range, local, calendarDay]);

  const maxCost = Math.max(0.01, ...(summary?.byDay ?? []).map((d) => d.cost));
  const summaryComplete = !!summary && !summary.readIncomplete;
  const recentIncomplete = summary?.readIncomplete || recentStatus === 'incomplete';
  const recentCount = recent.length || (recentIncomplete || recentStatus === 'pending' ? '—' : 0);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>用量统计</h1>
          <p>{local ? '按本机日期汇总 Codex 和多开实例的会话用量，包含直连请求。' : '实时查看经过网关的请求、缓存与用量。桌面客户端内可开启「用量状态栏」查看原生会话数据。'}</p>
        </div>
        <div className="actions">
          <div className="seg">
            {ranges.map((value) => (
              <button key={value} className={range === value ? 'on' : ''} aria-pressed={range === value} onClick={() => {
                setRange(value);
                try { localStorage.setItem(rangeKey, String(value)); } catch { /* Storage can be disabled. */ }
              }}>
                {value === 'today' ? '今天' : value === 'yesterday' ? '昨天' : `${value} 天`}
              </button>
            ))}
          </div>
          {!local && <Btn onClick={load}>
            <Ico name="refresh" size={13} /> 刷新
          </Btn>}
        </div>
      </div>

      {window.aurora && <div className="seg" style={{ marginBottom: 14 }} role="group" aria-label="统计来源">
        <button className={!local ? 'on' : ''} aria-pressed={!local} onClick={() => setLocal(false)}>网关请求</button>
        <button className={local ? 'on' : ''} aria-pressed={local} onClick={() => setLocal(true)}>本机 Codex</button>
      </div>}
      {local ? <CodexLocalUsagePanel key={`${calendarDay}:${range}`} days={range} /> : <>
      {(summaryError || liveError) && <div className="notice warning" role="alert">{[summaryError, liveError].filter(Boolean).join('；')}</div>}
      {range !== 'yesterday' && (
      <div className="card" style={{ marginBottom: 16 }}><div className="card-title"><span className={`dot ${live.length ? 'on' : 'off'}`} />实时请求<span className="sub">每 1.5 秒更新 · {live.length} 个进行中</span></div>{!live.length ? <p className="hint">正在等待经过云桥网关的请求。直连请求不经过网关，不会显示在这里。</p> : <div className="list">{live.map(r => <div className="list-row" key={r.id}><div className="grow"><b>{r.model}</b><p className="hint">{r.agent} · {r.providerName || '等待路由'} · {r.phase === 'streaming' ? '生成中' : r.phase === 'retrying' ? '正在重试' : '连接中'} · {Math.max(0, Math.round((Date.now() - r.startedAtMs) / 1000))} 秒{r.threadId ? ` · 会话 ${r.threadId.slice(0, 12)}` : ''}</p></div><div className="tag-list"><span className="chip">输入 {r.inputTokens == null ? '待返回' : fmtNum(r.inputTokens)}</span><span className="chip">输出 {r.outputTokens == null ? r.estimatedOutputTokens == null ? '待返回' : `约 ${fmtNum(r.estimatedOutputTokens)}` : fmtNum(r.outputTokens)}</span><span className="chip">缓存读 {r.cacheRead == null ? '未提供' : fmtNum(r.cacheRead)}</span><span className="chip">缓存写 {r.cacheWrite == null ? '未提供' : fmtNum(r.cacheWrite)}</span></div></div>)}</div>}</div>

      )}
      <div className="grid cols-4" style={{ marginBottom: 14 }}>
        <div className="card">
          <Stat k="已知价格估算" v={summaryComplete ? fmtCost(summary.totals.cost) : '—'} />
        </div>
        <div className="card">
          <Stat k="总 tokens" v={summaryComplete ? fmtNum(summary!.totals.inputTokens + summary!.totals.outputTokens) : '—'} />
        </div>
        <div className="card">
          <Stat k="调用次数" v={summaryComplete ? summary!.totals.calls : '—'} />
        </div>
        <div className="card">
          <Stat k="失败请求" v={summaryComplete ? summary!.totals.errors : '—'} />
        </div>
      </div>

      <div className="grid cols-4" style={{ marginBottom: 18 }}><div className="card"><Stat k="输入 Token（含缓存）" v={summaryComplete ? fmtNum(summary!.totals.inputTokens) : '—'} /></div><div className="card"><Stat k="缓存读取 Token" v={summaryComplete && summary!.totals.cacheReports ? fmtNum(summary!.totals.cacheRead) : '—'} /></div><div className="card"><Stat k="缓存写入 Token" v={summaryComplete && summary!.totals.cacheWriteReports ? fmtNum(summary!.totals.cacheWrite) : '—'} /></div><div className="card"><Stat k="缓存命中率" v={summaryComplete && summary!.totals.cacheReports ? `${((summary!.totals.cacheRate || 0) * 100).toFixed(1)}%` : '—'} /></div></div><p className="hint">命中率 = 缓存读取 ÷ 输入总量，仅统计提供缓存数据的请求。上游未返回的字段显示「—」，生成中的输出估算以完成后的上游数据为准。费用按本地价格估算。</p>

      {summaryComplete && !!summary!.totals.unpricedCalls && <div className="notice">{summary!.totals.unpricedCalls} 次请求价格未配置，未计入费用估算。可在模型管理中补充价格。</div>}
      <div className="seg" style={{ marginBottom: 12 }}>
        <button className={tab === 'overview' ? 'on' : ''} onClick={() => setTab('overview')}>
          概览
        </button>
        <button className={tab === 'requests' ? 'on' : ''} onClick={() => setTab('requests')}>
          请求日志 ({recentCount})
        </button>
      </div>

      {tab === 'overview' ? (
        <div className="grid cols-2">
          <div className="card">
            <div className="card-title">
              每日已知价格估算 <span className="sub">{typeof range === 'string' ? '本地日期 · 美元' : '美元'}</span>
            </div>
            <div className="bars">
              {(summaryComplete ? summary!.byDay : []).map((d) => (
                <div key={d.day} className="bar" style={{ height: `${Math.max(3, (d.cost / maxCost) * 100)}%` }}>
                  <span>
                    {d.day} · {fmtCost(d.cost)} · {d.calls} 次{d.unpricedCalls ? ` · ${d.unpricedCalls} 次未计价` : ''}
                  </span>
                </div>
              ))}
              {!summaryComplete && <div style={{ color: 'var(--muted)', fontSize: 12 }}>统计不完整，暂不展示汇总图表</div>}
              {summaryComplete && !summary!.byDay.length && <div style={{ color: 'var(--muted)', fontSize: 12 }}>暂无数据</div>}
            </div>
          </div>

          <div className="card">
            <div className="card-title">按供应商</div>
            <div className="list">
              {(summaryComplete ? summary!.byProvider : []).map((p) => (
                <div key={p.id} className="list-row">
                  <div className="grow">
                    <div>{p.name ?? p.id}</div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>{p.calls} 次 · {fmtNum(p.tokens)} tokens</div>
                  </div>
                  <span className="mono">{fmtCost(p.cost)}{p.unpricedCalls ? ` · ${p.unpricedCalls} 次未计价` : ''}</span>
                </div>
              ))}
              {!summaryComplete && <div style={{ color: 'var(--muted)', fontSize: 12 }}>统计不完整，暂不展示汇总图表</div>}
              {summaryComplete && !summary!.byProvider.length && <div style={{ color: 'var(--muted)', fontSize: 12 }}>暂无数据</div>}
            </div>
          </div>

          <div className="card">
            <div className="card-title">按模型</div>
            <div className="list scroll-y" style={{ maxHeight: 320 }}>
              {(summaryComplete ? summary!.byModel : []).map((m) => (
                <div key={m.id} className="list-row">
                  <div className="grow mono ellipsis" style={{ fontSize: 11.5 }}>
                    {m.id}
                  </div>
                  <span className="chip">{m.calls}</span>
                  <span className="mono">{fmtCost(m.cost)}{m.unpricedCalls ? ` · ${m.unpricedCalls} 次未计价` : ''}</span>
                </div>
              ))}
              {!summaryComplete && <div style={{ color: 'var(--muted)', fontSize: 12 }}>统计不完整，暂不展示汇总图表</div>}
            </div>
          </div>

          <div className="card">
            <div className="card-title">按客户端</div>
            <div className="list">
              {(summaryComplete ? summary!.byAgent : []).map((a) => (
                <div key={a.id} className="list-row">
                  <div className="grow">{a.id}</div>
                  <span className="chip">{a.calls} 次</span>
                  <span className="mono">{fmtNum(a.tokens)}</span>
                </div>
              ))}
              {!summaryComplete && <div style={{ color: 'var(--muted)', fontSize: 12 }}>统计不完整，暂不展示汇总图表</div>}
              {summaryComplete && !summary!.byAgent.length && <div style={{ color: 'var(--muted)', fontSize: 12 }}>暂无数据</div>}
            </div>
          </div>
        </div>
      ) : (
        <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
          {recentStatus === 'pending' ? (
            <p className="hint" role="status" style={{ padding: 16 }}>正在读取请求记录…</p>
          ) : recent.length === 0 ? (
            <Empty icon="📊" title={recentIncomplete ? '请求记录读取不完整' : range === 'today' ? '今天没有网关请求记录' : range === 'yesterday' ? '昨天没有网关请求记录' : '还没有网关请求记录'} hint={recentIncomplete ? '部分用量日志无法读取，请查看上方提示后重试。' : typeof range === 'string' ? '按运行云桥的电脑的本地日期统计，仅包含经过网关的请求，不包含直连请求。' : '这里只记录经过云桥网关的请求，不包含直连请求。查看 Codex 直连用量，请在云桥桌面端切换到「本机 Codex」。'} />
          ) : (
            <table className="tbl">
              {recent.length >= 200 && <caption className="hint" style={{ padding: 10 }}>仅显示所选时间范围内最近 200 条请求。</caption>}
              <thead>
                <tr>
                  <th style={{ width: 78 }}>时间</th>
                  <th style={{ width: 64 }}>状态</th>
                  <th>客户端 / 模型</th>
                  <th style={{ width: 72 }}>思考</th>
                  <th style={{ width: 140 }}>供应商</th>
                  <th style={{ width: 90 }}>输入</th>
                  <th style={{ width: 90 }}>输出</th>
                  <th>缓存读 / 写</th>
                  <th>命中率</th>
                  <th style={{ width: 80 }}>耗时</th>
                  <th style={{ width: 80 }}>费用</th>
                </tr>
              </thead>
              <tbody>
                {recent.slice(0, 200).map((r, i) => (
                  <tr key={r.requestId + i}>
                    <td className="mono" style={{ fontSize: 10.5 }}>{fmtTime(r.ts)}</td>
                    <td>
                      <span className={`chip ${r.status >= 200 && r.status < 300 ? 'ok' : 'bad'}`}>{r.status || 'ERR'}</span>
                    </td>
                    <td>
                      <div style={{ fontSize: 11.5 }}>{r.agent}</div>
                      <div className="mono ellipsis" style={{ fontSize: 10.5, color: 'var(--muted)', maxWidth: 260 }}>
                        {r.requestModel}
                        {r.requestModel !== r.model ? ` → ${r.model}` : ''}
                      </div>
                      {r.error && (
                        <div style={{ fontSize: 10.5, color: 'var(--danger)', maxWidth: 260, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                          {r.error}
                        </div>
                      )}
                    </td>
                    <td className="mono">{r.reasoningEffort || '—'}</td>
                    <td className="ellipsis">{r.providerName}</td>
                    <td className="mono"><span title={`输入：${r.inputTokens} Token`}>{fmtNum(r.inputTokens)}</span></td>
                    <td className="mono"><span title={`输出：${r.outputTokens} Token`}>{fmtNum(r.outputTokens)}</span>{r.reasoningTokens != null && <div className="hint" style={{ whiteSpace: 'nowrap' }} title={`推理：${r.reasoningTokens} Token`}>含推理 {fmtNum(r.reasoningTokens)}</div>}</td>
                    <td className="mono">{r.cacheReadKnown || r.cacheRead > 0 ? fmtNum(r.cacheRead) : '—'} / {r.cacheWriteKnown || r.cacheWrite > 0 ? fmtNum(r.cacheWrite) : '—'}</td>
                    <td>{(r.cacheReadKnown || r.cacheRead > 0) && r.inputTokens > 0 ? `${Math.min(100, r.cacheRead / r.inputTokens * 100).toFixed(1)}%` : '—'}{r.estimated && <small> 估算</small>}</td>
                    <td className="mono">{r.latencyMs}ms</td>
                    <td className="mono">{r.costKnown === false ? '价格未配置' : fmtCost(r.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      </>}
    </>
  );
}
