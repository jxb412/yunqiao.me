import React, { useEffect, useState } from 'react';
import type { CodexLocalUsage, CodexUsageCounts } from '../../../src/core/codexLocalUsage';
import { Btn, Ico, Stat } from '../components/ui';
import { call, fmtNum } from '../lib/api';

function detail(value: number, reports: number, calls: number) {
  if (!reports) return '—';
  return value.toLocaleString() + (reports < calls ? '（部分）' : '');
}

function Breakdown<T extends CodexUsageCounts>({ title, rows, label }: {
  title: string; rows: T[]; label: (row: T) => string;
}) {
  if (!rows.length) return null;
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="scroll-y" style={{ maxHeight: 340, overflowX: 'auto' }}>
        <table className="tbl" style={{ whiteSpace: 'nowrap' }}>
          <thead><tr><th>{title}</th><th>计量记录</th><th>输入</th><th>其中缓存读取</th><th>输出</th><th>其中推理</th><th>总 Token</th></tr></thead>
          <tbody>{rows.map(row => (
            <tr key={label(row)} className="mono">
              <td>{label(row)}</td><td>{row.calls.toLocaleString()}</td>
              <td>{row.inputTokens.toLocaleString()}</td><td>{detail(row.cacheRead, row.cacheReports, row.calls)}</td>
              <td>{row.outputTokens.toLocaleString()}</td><td>{detail(row.reasoningTokens, row.reasoningReports, row.calls)}</td>
              <td>{(row.inputTokens + row.outputTokens).toLocaleString()}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

export function CodexLocalUsagePanel({ days }: { days: 7 | 14 | 30 | 'yesterday' }) {
  const [data, setData] = useState<CodexLocalUsage>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    call<CodexLocalUsage>('usage.codexLocal', { days }).then(
      result => { if (active) setData(result); },
      () => { if (active) setError('本机会话用量读取失败，请稍后刷新。'); },
    ).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [days, revision]);
  const totals = data?.totals;
  return (
    <>
      <div className="row" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
        <div className="grow hint">仅在本机读取。经过网关的会话可能在两处都有记录，请勿相加。{data && ` 已扫描 ${data.scannedFiles} 个文件。`}</div>
        <Btn disabled={busy} onClick={() => setRevision(n => n + 1)}><Ico name="refresh" size={13} /> {busy ? '扫描中…' : '刷新'}</Btn>
      </div>
      {error && <div className="notice warning" role="alert">{error}{data && ' 下方保留上次结果。'}</div>}
      {data?.readIncomplete && <div className="notice warning" role="alert">{data.readWarning || '部分记录无法读取，仅显示已读部分。'}</div>}
      {data && totals && (totals.calls ? <>
        <div className="grid cols-4" style={{ marginBottom: 12 }}>
          <div className="card"><Stat k="总 Token" v={fmtNum(totals.inputTokens + totals.outputTokens)} /></div>
          <div className="card"><Stat k="输入（含缓存）" v={fmtNum(totals.inputTokens)} /></div>
          <div className="card"><Stat k="输出（含推理）" v={fmtNum(totals.outputTokens)} /></div>
          <div className="card"><Stat k="计量记录" v={totals.calls.toLocaleString()} /></div>
        </div>
        <p className="hint">一条记录可能包含多次请求。未上报的明细显示「—」，仅部分记录上报时标注「部分」。</p>
        <Breakdown title="会话类型" rows={data.byRole} label={row => row.role === 'main' ? '主会话' : '子代理'} />
        <Breakdown title="模型" rows={data.byModel} label={row => row.model} />
        <Breakdown title="日期" rows={data.byDay} label={row => row.day} />
      </> : !data.readIncomplete && <div className="card">所选时段没有本机 Codex 计量记录。</div>)}
    </>
  );
}
