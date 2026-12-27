import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Btn, Field, Modal, useToast } from '../components/ui';
import { call, type AppState, type Provider } from '../lib/api';
import type { CompactionSettings } from '../../../src/core/gateway/compactionPolicy';
import { defaultAutoCompactTokenLimit, isValidContextWindow } from '../../../src/core/modelContext';

function host(p?: Provider) {
  try { return p && new URL(p.baseUrl).host; } catch { return ''; }
}
function valid(value?: string) {
  const parsed = Number(value);
  return isValidContextWindow(parsed) ? parsed : undefined;
}
function Choice({ label, providers, provider, model, update }: {
  label: '原' | '压缩'; providers: Provider[]; provider?: Provider; model?: string;
  update: (id: string, model: string) => void;
}) {
  return <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(210px, 100%), 1fr))' }}>
    <Field label={label + '供应商'}>
      <select className="select" aria-label={label + '供应商'} value={provider?.id || ''} onChange={event => {
        const p = providers.find(p => p.id === event.target.value);
        update(p?.id || '', p?.models[0]?.id || '');
      }}>
        <option value="">请选择供应商</option>
        {providers.map(p => <option key={p.id} value={p.id}>{p.name} · {host(p)}</option>)}
      </select>
    </Field>
    <Field label={label + '模型'}>
      <select className="select" aria-label={label + '模型'} disabled={!provider} value={model || ''}
        onChange={event => update(provider?.id || '', event.target.value)}>
        <option value="">请选择模型</option>
        {provider?.models.map(m => <option value={m.id} key={m.id}>{m.id}</option>)}
      </select>
    </Field>
  </div>;
}

export default function CodexCompaction({ state }: { state: AppState }) {
  const toast = useToast();
  const [draft, setDraft] = useState<CompactionSettings>();
  const [flags, setFlags] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  if (!window.aurora) return null;
  const providers = (state?.providers ?? []).filter(p => p.enabled && !p.official && p.id !== 'official' && p.models.length && host(p));
  const source = providers.find(p => p.id === draft?.sourceId);
  const target = providers.find(p => p.id === draft?.targetId);
  const src = source?.models.find(m => m.id === draft?.sourceModel);
  const dst = target?.models.find(m => m.id === draft?.targetModel);
  const key = JSON.stringify([source?.id, source?.baseUrl, src?.id, source?.updatedAt, target?.id, target?.baseUrl, dst?.id, target?.updatedAt]);
  const same = !!src && !!dst && source === target && src.id === dst.id;
  const allowed = !!src && !!dst && !same;
  const update = (patch: Partial<CompactionSettings>) => {
    setDraft(current => current && { ...current, ...patch });
    setConfirmed(''); setError('');
  };
  const open = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setConfirmed(''); setError('');
    try {
      const [result, native] = await Promise.all([call<CompactionSettings>('codex.compaction.get'),
        call('codex.flags').catch(() => undefined)]);
      setFlags(native?.flags ?? {}); setDraft(result);
    } catch { toast.push('无法读取自动压缩设置，请稍后重试。', 'bad'); }
    finally { pending.current = false; setBusy(false); }
  };
  const canSave = !!draft && (!draft.enabled || (allowed && confirmed === key));
  const save = async () => {
    if (!draft || pending.current || !canSave) return;
    pending.current = true; setBusy(true); setError('');
    try {
      const result = await call<CompactionSettings>('codex.compaction.save', {
        enabled: draft.enabled, reportedUsage: draft.reportedUsage,
        ...(draft.enabled && { sourceId: source!.id, sourceModel: src!.id, targetId: target!.id, targetModel: dst!.id,
          targetUrl: target!.baseUrl, sourceUrl: source!.baseUrl, confirmed: true }),
      });
      if (result.warning) { setError(result.warning); setConfirmed(''); return; }
      setDraft(undefined); toast.push('已保存，后续网关请求生效。', 'ok');
    } catch (e: any) { setError(e.message || '保存失败，请重试。'); }
    finally { pending.current = false; setBusy(false); }
  };
  const close = () => { if (!pending.current) setDraft(undefined); };
  const windowSize = valid(flags.model_context_window);
  const limit = valid(flags.model_auto_compact_token_limit);
  const recommended = defaultAutoCompactTokenLimit(windowSize);
  const effective = recommended && limit ? Math.min(recommended, limit) : recommended ?? limit;
  return <>
    <Btn onClick={open} disabled={busy}>自动压缩</Btn>
    {draft && createPortal(<Modal title="自动压缩" onClose={close}
      sub="用于通过本机云桥网关连接的 Codex / ChatGPT 编程会话。直连请求不经过这里。"
      foot={<><Btn onClick={close} disabled={busy}>取消</Btn><Btn variant="primary" onClick={save} disabled={!canSave || busy}>保存设置</Btn></>}>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, overflowWrap: 'anywhere' }}>
        <label className="checkbox-label"><input type="checkbox" aria-label="按上报用量判断压缩" checked={draft.reportedUsage}
          onChange={e => update({ reportedUsage: e.target.checked })} /> 按上报用量判断压缩</label>
        <p className="hint">告诉兼容的 Codex 客户端上游用量已含推理，减少重复估算导致的提前压缩。仅在上游确实包含推理用量时开启。实际时机由客户端决定。</p>
        <div className="notice">本机默认配置 · 窗口 {windowSize ?? '由模型决定'} · 预计阈值 {effective ? effective + ' Token' : '由模型决定'}。模型目录、独立实例或手动配置可能不同。</div>
        <label className="checkbox-label"><input type="checkbox" aria-label="指定压缩模型" checked={draft.enabled}
          onChange={e => update({ enabled: e.target.checked })} /> 指定压缩模型</label>
        <p className="hint">仅处理选定原模型的内联摘要和远程 V2 压缩。正常对话保持原线路。官方账号和旧版原生压缩接口不改派。</p>
        {draft.warning && <div role="alert" className="notice warning">{draft.warning}</div>}
        {draft.enabled && <>
          {!providers.length && <div className="notice">请先在「我的供应商」启用 API 供应商并添加模型。</div>}
          <Choice label="原" providers={providers} provider={source} model={src?.id}
            update={(sourceId, sourceModel) => update({ sourceId, sourceModel })} />
          <Choice label="压缩" providers={providers} provider={target} model={dst?.id}
            update={(targetId, targetModel) => update({ targetId, targetModel })} />
          {src && <p className="hint">原模型窗口 {src.contextWindow ?? '未知'} · 按 90% 预计阈值 {defaultAutoCompactTokenLimit(src.contextWindow) ?? '未知'} · 压缩模型窗口 {dst?.contextWindow ?? '未知'}</p>}
          {same && <div className="notice warning">请选择不同的压缩模型。</div>}
          {state.plugins?.some(p => p.enabled) && <div className="notice warning">已启用网关中间件，跨模型压缩将暂停，避免绕过拦截或改写规则。</div>}
          {allowed && <>
            <div className="notice warning">压缩时，将把历史对话、工具参数和结果中的文本发给 {target!.name}（{host(target)}）的 {dst!.id}，可能单独计费。云桥会遮蔽常见敏感字段，仍可能包含代码和隐私。摘要可被本机会话明文保存。失败时优先交回原模型，可能产生额外用量。</div>
            <label className="checkbox-label"><input type="checkbox" aria-label="确认发送会话内容" checked={confirmed === key}
              onChange={e => setConfirmed(e.target.checked ? key : '')} /> 我同意向上述压缩模型发送这些会话内容</label>
          </>}
        </>}
        {draft.last && <p className="hint">最近一次 · {new Date(draft.last.at).toLocaleString()} · {draft.last.message}</p>}
        {error && <div role="alert" className="notice warning">{error}</div>}
      </fieldset>
    </Modal>, document.body)}
  </>;
}
