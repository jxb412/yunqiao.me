import React, { useEffect, useState } from 'react';
import type { CodexInstance, CodexInstanceDraft, CodexInstanceList, CodexInstanceProvider } from '../../../src/core/codexInstances';
import { call } from '../lib/api';
import { Btn, Field, Ico, Modal, useToast } from './ui';
import '../styles/codex-instances.css';

function defaultBinding(provider?: CodexInstanceProvider) {
  return { providerId: provider?.id ?? '', keyId: provider?.keys[0]?.id ?? '', model: provider?.models[0] ?? '' };
}

function keyLabel(provider: CodexInstanceProvider, keyId: string) {
  const index = provider.keys.findIndex(key => key.id === keyId);
  const label = provider.keys[index]?.label;
  if (!label) return `Key ${index + 1}`;
  return provider.keys.some((key, i) => i !== index && key.label === label) ? `${label} · Key ${index + 1}` : label;
}

function InstanceEditor({ initial, providers, onClose, onSaved }: {
  initial: CodexInstanceDraft;
  providers: CodexInstanceProvider[];
  onClose: () => void;
  onSaved: (instance: CodexInstance) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const provider = providers.find(item => item.id === draft.providerId);
  const [custom, setCustom] = useState(!provider?.models.includes(initial.model));
  const hasKey = provider?.keys.some(key => key.id === draft.keyId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const valid = !!(draft.name.trim() && hasKey && draft.model.trim());

  function selectProvider(id: string) {
    const selected = providers.find(item => item.id === id);
    setDraft({ ...draft, ...defaultBinding(selected) });
    setCustom(!selected?.models.length);
  }

  async function save() {
    if (saving || !valid) return;
    setSaving(true);
    setError('');
    try {
      const saved = await call<CodexInstance>('codexInstances.save', {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim(), providerId: draft.providerId, keyId: draft.keyId, model: draft.model.trim(),
      });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请重试。');
      setSaving(false);
    }
  }

  return <Modal title={draft.id ? '编辑 Codex 实例' : '新建 Codex 实例'} width={480}
    sub={draft.id ? '设置在下次启动时生效。请退出对应窗口后重新启动。继续旧对话时，请核对会话中选中的模型。' : undefined}
    onClose={() => { if (!saving) onClose(); }}
    foot={<><Btn disabled={saving} onClick={onClose}>取消</Btn><button className="btn primary" type="submit" form="codex-instance-editor" disabled={saving || !valid}>{saving ? '保存中…' : '保存实例'}</button></>}>
    <form id="codex-instance-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
      <Field label="实例名称"><input className="input" aria-label="实例名称" maxLength={100} autoComplete="off" disabled={saving} placeholder="例如：工作项目"
        value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
      <Field label="供应商"><select className="select" aria-label="供应商" disabled={saving} value={provider?.id ?? ''} onChange={event => selectProvider(event.target.value)}>
        {!provider && <option disabled value="">请重新选择供应商</option>}
        {providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>
      <Field label="API Key"><select className="select" aria-label="API Key" disabled={saving || !provider} value={hasKey ? draft.keyId : ''} onChange={event => setDraft({ ...draft, keyId: event.target.value })}>
        {!hasKey && <option disabled value="">请选择可用的 Key</option>}
        {provider?.keys.map(key => <option key={key.id} value={key.id}>{keyLabel(provider, key.id)}</option>)}
      </select></Field>
      <Field label="模型">
        {!!provider?.models.length && <select className="select" aria-label="模型" disabled={saving} value={custom ? '' : draft.model}
          onChange={event => { setCustom(!event.target.value); setDraft({ ...draft, model: event.target.value }); }}>
          {provider.models.map(model => <option key={model} value={model}>{model}</option>)}
          <option value="">手动输入模型 ID</option>
        </select>}
        {(custom || !provider?.models.length) && <input className="input mono" aria-label="模型 ID" value={draft.model} maxLength={256} placeholder="输入供应商提供的模型 ID"
          autoComplete="off" disabled={saving || !provider} onChange={event => setDraft({ ...draft, model: event.target.value })} />}
      </Field>
      {error && <p className="notice warning" role="alert">{error}</p>}
    </form>
  </Modal>;
}

function InstanceRow({ instance, provider, supported, loading, onEdit }: {
  instance: CodexInstance;
  provider?: CodexInstanceProvider;
  supported: boolean;
  loading: boolean;
  onEdit: () => void;
}) {
  const hasKey = provider?.keys.some(key => key.id === instance.keyId);
  const [starting, setStarting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  useEffect(() => setFeedback(null), [instance.providerId, instance.keyId, instance.model]);
  async function launch() {
    if (starting || !supported || !hasKey) return;
    setStarting(true);
    setFeedback(null);
    try {
      setFeedback(await call<{ ok: boolean; message: string }>('codexInstances.launch', { id: instance.id }));
    } catch (err) {
      setFeedback({ ok: false, message: err instanceof Error ? err.message : '启动失败，请重试。' });
    } finally {
      setStarting(false);
    }
  }
  return <article className="codex-instance" aria-label={instance.name}>
    <div className="codex-instance-line">
      <div className="grow">
        <h3>{instance.name}</h3>
        <dl>
          <div><dt>供应商</dt><dd>{provider?.name ?? '不可用'}</dd></div>
          <div><dt>Key</dt><dd>{provider && hasKey ? keyLabel(provider, instance.keyId) : '不可用'}</dd></div>
          <div><dt>模型</dt><dd>{instance.model}</dd></div>
        </dl>
      </div>
      <div className="row"><Btn size="sm" disabled={loading || starting} onClick={onEdit}>编辑</Btn><Btn variant="primary" size="sm" disabled={loading || starting || !hasKey || !supported} onClick={launch}><Ico name="play" size={12} />{starting ? '启动中…' : '启动实例'}</Btn></div>
    </div>
    {!hasKey && <p className="codex-instance-error" role="alert">绑定的供应商或 Key 已不可用，请编辑实例并重新选择。</p>}
    {feedback && <p className={feedback.ok ? 'codex-instance-result' : 'codex-instance-error'} role={feedback.ok ? 'status' : 'alert'}>{feedback.message}</p>}
  </article>;
}

export default function CodexInstances({ platform, onProviders }: { platform: string; onProviders: () => void }) {
  const toast = useToast();
  const [snapshot, setSnapshot] = useState<CodexInstanceList | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<CodexInstanceDraft | null>(null);
  const supported = platform === 'win32' || platform === 'darwin';
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    call<CodexInstanceList>('codexInstances.list').then(data => {
      if (active) setSnapshot(data);
    }).catch(err => {
      if (active) { setError(err instanceof Error ? err.message : '读取实例失败，请重试。'); setSnapshot(null); }
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);

  function saved(instance: CodexInstance) {
    setSnapshot(previous => {
      if (!previous) return previous;
      const instances = draft?.id ? previous.instances.map(item => item.id === instance.id ? instance : item) : [...previous.instances, instance];
      return { ...previous, instances };
    });
    setDraft(null);
    toast.push(`已保存实例「${instance.name}」`, 'ok');
  }
  return <section className="card codex-instances" aria-labelledby="codex-instances-heading">
    <div className="section-heading">
      <h2 id="codex-instances-heading">Codex 桌面实例</h2>
      <div className="row wrap">
        <Btn size="sm" disabled={loading} onClick={() => setRevision(value => value + 1)}><Ico name="refresh" size={12} />刷新列表</Btn>
        <Btn size="sm" variant="primary" disabled={loading || !snapshot?.providers.length} onClick={() => setDraft({ name: '', ...defaultBinding(snapshot?.providers[0]) })}><Ico name="plus" size={12} />新建实例</Btn>
      </div>
    </div>
    <p className="muted">每个实例使用独立的配置与会话目录，可同时打开，分别连接所选供应商、Key 和模型。</p>
    {!supported && <p className="notice" role="status">桌面实例启动支持 Windows 和 macOS。</p>}
    {error && <p className="notice warning" role="alert">{error}</p>}
    {loading && <p className="muted" role="status">正在读取实例…</p>}
    {snapshot && <>
      {!!snapshot.warnings?.length && <div className="notice warning" role="alert">{snapshot.warnings.join(' ')}</div>}
      {!snapshot.providers.length && <div className="notice row wrap"><span className="grow">暂无可直连的供应商。请启用 OpenAI Responses 供应商和 Key。直连要求供应商请求头、供应商代理和云桥全局代理均为空。</span><Btn size="sm" onClick={onProviders}>管理供应商</Btn></div>}
      {snapshot.instances.length ? snapshot.instances.map(instance => <InstanceRow key={instance.id} instance={instance} provider={snapshot.providers.find(item => item.id === instance.providerId)}
        supported={supported} loading={loading} onEdit={() => setDraft({ ...instance })} />) : !!snapshot.providers.length && <p className="codex-instance-empty">还没有桌面实例，点击「新建实例」开始配置。</p>}
    </>}
    {draft && snapshot && <InstanceEditor initial={draft} providers={snapshot.providers} onSaved={saved} onClose={() => setDraft(null)} />}
  </section>;
}
