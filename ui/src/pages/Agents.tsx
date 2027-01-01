import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useModelDiscovery } from './useModelDiscovery';
import PresetPicker from '../components/PresetPicker';
import ClientRestart from '../components/ClientRestart';
import { OfficialAccountDialog, officialKind } from '../components/OfficialAccount';
import ClientPermissions from '../components/ClientPermissions';
import ManualClientGuide from '../components/ManualClientGuide';
import ClientDiagnostics from '../components/ClientDiagnostics';
import ClientConnectionTests from '../components/ClientConnectionTests';
import DesktopSetupRecovery from '../components/DesktopSetupRecovery';
import ContextCompactHint from '../components/ContextCompactHint';
import ClientConnectionOverview from '../components/ClientConnectionOverview';
import { applyContextDefaults } from '../../../src/core/modelContext';
import { fillModelMetadata, matchingPreset } from '../../../src/core/modelMetadata';
import { nativeDirectParameters } from '../../../src/core/agents/directConnection';
import { isClaudeDesktopModel } from '../../../src/core/agents/claudeDesktopModels';
import type { PageProps } from '../App';
import { Btn, Empty, Field, Ico, Modal, useToast } from '../components/ui';
import { AgentCatalogItem, AgentDetection, CloudCatalog, Preset, Provider, PROTOCOL_TEXT, call, fmtCtx } from '../lib/api';

const BRANDS: Record<string, { mark: string; color: string; bg: string }> = {
  'claude-code': { mark: '✳', color: '#ae6a48', bg: '#fbf0e9' }, 'claude-desktop': { mark: '✳', color: '#ae6a48', bg: '#fbf0e9' },
  'codex-cli': { mark: '>_', color: '#262e3c', bg: '#edf0f4' }, 'codex-desktop': { mark: 'C', color: '#262e3c', bg: '#edf0f4' },
  'chatgpt-desktop': { mark: '◎', color: '#16866e', bg: '#eaf7f2' }, 'gemini-cli': { mark: '✦', color: '#5273df', bg: '#edf2ff' },
  deepseek: { mark: 'D', color: '#4368dc', bg: '#edf2ff' }, workbuddy: { mark: 'W', color: '#725ad2', bg: '#f1edfc' },
  'qwen-code': { mark: 'Q', color: '#7459d2', bg: '#f1edfc' }, 'kimi-code': { mark: 'K', color: '#333e55', bg: '#eef0f5' },
};
const ORDER = ['claude-code', 'claude-desktop', 'codex-cli', 'chatgpt-desktop', 'workbuddy', 'deepseek', 'gemini-cli'];
const FILTERS = [['all', '全部客户端'], ['desktop', '桌面应用'], ['cli', '命令行工具'], ['service', 'API / 服务'], ['connected', '已接入']];
const NEW_PROVIDER: Partial<Provider> = { name: '', baseUrl: '', format: 'openai-chat', models: [] };
const claudeRoles = ['opus', 'sonnet', 'haiku'] as const;
function reusableRelay(state: PageProps['state'], id: string) {
  const agent = state.agents[id], choice = agent?.lastRelay;
  if (!window.aurora || !choice || agent.connected || agent.pendingReapply) return;
  const provider = state.providers.find(p => p.id === choice.providerId && p.enabled);
  if (!provider || !provider.models.some(m => m.id === choice.model)) return;
  if (choice.authMode === 'coexist' && (!state.codexCoexist?.identity.available || !state.codexCoexist.models.some(m => m.official))) return;
  return { choice, provider };
}
export function ClientMark({ id, name }: { id: string; name: string }) { const b = BRANDS[id] || { mark: name.charAt(0), color: '#586781', bg: '#eff2f7' }; return <span className="client-mark" style={{ color: b.color, background: b.bg }}>{b.mark}</span>; }

export default function Agents({ state, reload, go }: PageProps) {
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<AgentCatalogItem | null>(null);
  const [reuse, setReuse] = useState(false);
  const [signIn, setSignIn] = useState('');
  const [restoring, setRestoring] = useState<AgentCatalogItem | null>(null);
  const [restoreFailure, setRestoreFailure] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [detectError, setDetectError] = useState('');
  const toast = useToast();
  const clients = useMemo(() => [...state.agentCatalog].sort((a, b) => (ORDER.indexOf(a.id) < 0 ? 99 : ORDER.indexOf(a.id)) - (ORDER.indexOf(b.id) < 0 ? 99 : ORDER.indexOf(b.id))).filter(a => (filter === 'all' || (filter === 'connected' ? state.agents[a.id]?.connected : a.category === filter)) && `${a.name} ${a.vendor} ${a.description}`.toLowerCase().includes(query.toLowerCase())), [state, filter, query]);
  const connected = state.agentCatalog.filter(a => state.agents[a.id]?.connected).length;
  async function detect() {
    setBusy(true); setDetectError('');
    try {
      const scanned = window.aurora ? await call('localClients.scan') : null;
      await call('agent.detect'); await reload();
      if (scanned?.ok === false) throw new Error(scanned.warnings?.join('；') || '部分本机配置未能读取，请检查扫描详情后重试。');
      toast.push('本地客户端与已有供应商配置已更新', 'ok');
    } catch (e: any) { setDetectError(e.message || '检测未完成，请重试'); }
    finally { setBusy(false); }
  }
  return <>
    <div className="page-head"><div><div className="eyebrow">YOUR AI, CONNECTED</div><h1>连接你的 AI 客户端<span className="heading-dot">.</span></h1><p>选择客户端，使用自己的官方账号，或通过 API 密钥接入中转。</p></div><div className="actions"><Btn disabled={busy} onClick={detect}><Ico name="refresh" size={14} />{busy ? '正在检测…' : '检测本地客户端'}</Btn></div></div>
    {detectError && <div className="notice warning" role="alert">{detectError}<Btn size="sm" onClick={() => go('providers')}>查看本机扫描详情</Btn></div>}
    {!state.providers.length && !!window.aurora && <div className="notice"><Ico name="bolt" /><span className="grow">第一次使用云桥？绑定平台会员，查看新客活动与可领取额度。</span><Btn size="sm" onClick={() => go('membership')}>查看会员活动 →</Btn></div>}
    {Object.values(state.detected).some(item => item.detecting) && <p className="hint" role="status">正在后台检测已安装的客户端，你可以先选择客户端并预览配置。</p>}
    <ClientConnectionOverview state={state} go={go} onConfigure={setSelected} />
    {connected === 0 && <section className="connect-hero">
      <div className="hero-copy"><span className="hero-label"><span className="dot on" />一个工作空间，连接更多可能</span><h2>喜欢的客户端，<br />配上合适的模型。</h2><p>国内、国际、本地模型，统一管理。<br />从下面选择一个客户端，开始你的第一次连接。</p><div className="hero-facts"><span><Ico name="shield" size={14} />配置自动备份</span><span><Ico name="route" size={14} />多供应商切换</span><span><Ico name="chat" size={14} />本地会话管理</span></div></div>
      <div className="connection-map" aria-hidden="true"><div className="map-label">你的工具</div><div className="map-clients"><span>✳ Claude</span><span>〉_ Codex</span><span>W WorkBuddy</span></div><div className="map-lines"><i /><i /><i /></div><div className="map-hub"><Ico name="route" size={25} /><b>云桥 AI</b></div><div className="map-lines right"><i /><i /><i /></div><div className="map-providers"><span><i style={{ background: '#566cda' }} />DeepSeek</span><span><i style={{ background: '#21947c' }} />OpenAI</span><span><i style={{ background: '#a77654' }} />Anthropic</span></div><div className="map-caption">客户端 · 供应商 · 模型</div></div>
    </section>}
    <div className="onboarding-path"><div className="current"><span>1</span><div><b>选择客户端</b><small>找到你使用的工具</small></div></div><i>→</i><div><span>2</span><div><b>选择供应商和模型</b><small>获取列表或手动输入模型 ID</small></div></div><i>→</i><div><span>3</span><div><b>保存配置</b><small>支持自动接入时先备份再写入</small></div></div></div>
    <div className="section-heading"><h2>选择一个客户端 <span>{state.agentCatalog.length}</span></h2><span className="muted">已接入 {connected} 个 · 已启用 {state.providers.filter(p => p.enabled).length} 家供应商</span></div>
    <div className="filter-bar"><div className="segments">{FILTERS.map(([id, name]) => <button className={filter === id ? 'selected' : ''} key={id} onClick={() => setFilter(id)}>{name}</button>)}</div><div className="search-input"><Ico name="search" size={15} /><input aria-label="搜索客户端" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索客户端…" /></div></div>
    <div className="client-grid">{clients.map(a => {
      const st = state.agents[a.id]; const found = state.detected[a.id];
      const relay = reusableRelay(state, a.id);
      return <article className={`client-card ${st?.connected ? 'is-connected' : ''}`} key={a.id}>
        <div className="client-card-top"><ClientMark id={a.id} name={a.name} /><span className={`client-state ${st?.connected ? 'connected' : ''}`}><span className={`dot ${st?.connected ? 'on' : 'off'}`} />{st?.connected ? '已接入' : found?.installed ? '已检测到' : found?.configured ? '发现本地配置' : found?.detecting ? '正在检测' : a.category === 'service' ? 'API 服务' : '待配置'}</span></div>
        <h3>{a.name}</h3>{found?.productName && <small className="hint">识别为 {found.productName}{found.version ? ` · ${found.version}` : ''}</small>}<div className="client-vendor">{a.vendor}<span>·</span>{a.category === 'desktop' ? '桌面应用' : a.category === 'cli' ? '命令行工具' : 'API / 服务'}</div>
        <p className="client-description">{a.description}</p>
        <div className="tag-list"><span className={`chip ${a.support === 'automatic' ? 'accent' : ''}`}>{a.support === 'automatic' ? '自动配置' : a.support === 'unsupported' ? '官方账号登录' : '手动接入'}</span>{st?.connected && <span className="chip ok ellipsis" title={st.model}>{st.model}</span>}{a.protocol && a.support !== 'unsupported' && <span className="chip">{PROTOCOL_TEXT[a.protocol] || a.protocol}</span>}</div>
        <div className="client-card-actions"><button className="text-button" onClick={() => a.docsUrl ? call('app.openExternal', { url: a.docsUrl }) : setSelected(a)}>接入说明 <span>↗</span></button><div className="grow" />{(st?.connected || st?.pendingReapply && st.backupPath) && <Btn variant="ghost" size="sm" onClick={() => { setRestoreFailure(null); setRestoring(a); }}>恢复</Btn>}<Btn variant={a.support === 'unsupported' ? 'default' : 'primary'} size="sm" onClick={() => setSelected(a)}>{a.support === 'unsupported' ? '查看说明' : st?.connected ? '更换配置' : '开始配置'} <span>→</span></Btn></div>
        {window.aurora && officialKind(a.id) && <button className="official-shortcut" onClick={() => setSignIn(a.id)}><Ico name="user" size={14} />{st?.connected || st?.pendingReapply ? '切回官方账号' : '官方账号登录'}<span className="grow" />→</button>}
        {relay && <button className="official-shortcut" onClick={() => { setReuse(true); setSelected(a); }}>
          <Ico name="route" size={14} />切回上次中转<span className="grow ellipsis" title={relay.choice.model}>{relay.provider.name}</span>→
        </button>}
        <div className="client-tools"><ClientRestart agent={a} /><ClientDiagnostics agent={a} />{st?.connected && <ClientPermissions agent={a} onRestored={reload} />}</div>
      </article>;
    })}</div>
    {!clients.length && <Empty icon="⌕" title="没有匹配的客户端" hint="调整筛选条件，或搜索 Claude、Codex、WorkBuddy。" />}
    <div className="page-footnote"><Ico name="cloud" size={15} /><span>还没有模型服务？从厂商目录发现国内外供应商。</span><button className="text-button" onClick={() => go('catalog')}>浏览厂商目录 →</button></div>
    {selected && <ConnectWizard agent={state.agentCatalog.find(agent => agent.id === selected.id) || selected} state={state} reload={reload}
      reuse={reuse} onClose={() => { setSelected(null); setReuse(false); }} />}
    {signIn && <OfficialAccountDialog kind={officialKind(signIn)!} agentId={signIn} state={state} reload={reload} onClose={() => setSignIn('')} />}
    {restoring && <Modal title={`恢复 ${restoring.name} 的原配置`} sub="恢复本轮接入前的备份。若曾另建恢复点，恢复后可能仍会使用之前的网关或带回原文件的错误。" onClose={() => { if (!busy) setRestoring(null); }} foot={<><Btn disabled={busy} onClick={() => setRestoring(null)}>取消</Btn><Btn variant="primary" disabled={busy} onClick={async () => { setBusy(true); setRestoreFailure(null); try { const r = await call('agent.disconnect', { agentId: restoring.id }); if (!r.ok) { if (r.configApplied === true) setRestoreFailure(r); throw new Error(r.message); } await reload(); setRestoring(null); toast.push(r.message || '原配置已恢复，重启客户端后生效', 'ok'); } catch (e: any) { toast.push(e.message, 'bad'); } finally { setBusy(false); } }}>{busy ? '正在恢复配置…' : '恢复原配置'}</Btn></>}><div className="notice">{['codex-cli', 'chatgpt-desktop', 'codex-desktop'].includes(restoring.id) ? '先恢复原配置，再尝试整理对应历史。客户端运行中或历史处理暂未完成，都不影响配置恢复；保存工作并重启客户端后生效。' : '恢复后，请重启对应客户端。你的历史会话不受此操作影响。'}</div>{restoreFailure?.configApplied === true && <div className="notice warning" role="alert"><b>{restoreFailure.partialConfig ? '原配置只完成了部分恢复。' : restoreFailure.pendingReapply ? '原配置已恢复，但云桥连接记录未保存。' : '客户端配置已有更改，操作未完成。'}</b>{restoreFailure.partialConfig ? '已恢复的文件保持原样，没有自动改回当前网关配置。请退出客户端，核对以下路径，并按备份清单手动完成或调整恢复。' : restoreFailure.pendingReapply ? '已完成的配置恢复保持原样，不会自动改回网关设置。请退出客户端，检查实际配置，再按备份清单手动处理连接状态。' : '配置不会自动撤回。请退出客户端，按备份清单手动检查。'}{Array.isArray(restoreFailure.appliedFiles) && restoreFailure.appliedFiles.map((file: string, index: number) => <p className="mono muted" key={`${file}-${index}`}>{file}</p>)}{typeof restoreFailure.failedFile === 'string' && <p>发生问题的路径 <span className="mono muted">{restoreFailure.failedFile}</span></p>}{typeof restoreFailure.backup === 'string' && <p className="mono muted">备份清单 {restoreFailure.backup}</p>}</div>}</Modal>}
  </>;
}

function ConnectWizard({ agent, state, reload, onClose, reuse }: { agent: AgentCatalogItem; state: PageProps['state']; reload: PageProps['reload']; onClose: () => void; reuse: boolean }) {
  const [signIn, setSignIn] = useState(false);
  const previous = state.agents[agent.id];
  const codingDesktop = ['chatgpt-desktop', 'codex-desktop'].includes(agent.id);
  const codex = agent.id === 'codex-cli' || codingDesktop;
  const officialAvailable = codex && !!state.codexCoexist?.identity.available;
  const officialModels = (state.codexCoexist?.models || []).filter(m => m.official).map(m => ({ id: m.upstreamModel, displayName: m.displayName, contextWindow: m.contextWindow }));
  const coexistReady = officialAvailable && officialModels.length > 0;
  const officialProvider: Provider | undefined = officialAvailable ? { id: 'official', name: 'ChatGPT 官方账号', format: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', apiKeys: [], models: officialModels, enabled: officialModels.length > 0, priority: 0, createdAt: '', updatedAt: '' } : undefined;
  const [justSaved, setJustSaved] = useState<Provider>();
  const choices = [...(officialProvider ? [officialProvider] : []), ...state.providers];
  // reload() publishes via startTransition and may fail even after a successful save.
  const published = !!justSaved && choices.some(p => p.id === justSaved.id);
  if (justSaved && !published) choices.push(justSaved);
  useEffect(() => { if (published) setJustSaved(undefined); }, [published]);
  const [resume] = useState(() => reuse ? reusableRelay(state, agent.id)?.choice : undefined);
  const initial = resume || previous;
  const [step, setStep] = useState(resume ? 1 : 0);
  const [providerId, setProviderId] = useState(() =>
    choices.find(p => p.enabled && p.id === initial?.providerId)?.id || choices.find(p => p.enabled)?.id || '');
  const [authMode, setAuthMode] = useState<'api' | 'coexist'>(initial?.mode !== 'direct' && coexistReady ? initial?.authMode || 'coexist' : 'api');
  const [mode, setMode] = useState<'gateway' | 'direct'>(initial?.mode === 'direct' ? 'direct' : 'gateway');
  const previouslyManaged = !!(previous?.connected || previous?.pendingReapply);
  const [permissionMode, setPermissionMode] = useState<'preserve' | 'full-access'>(previouslyManaged ? previous?.permissionMode || 'preserve' : 'preserve');
  const [skipOnboarding, setSkipOnboarding] = useState(previouslyManaged && previous?.skipOnboarding === true);
  const [model, setModel] = useState(initial?.providerId === providerId ? initial?.model || '' : '');
  const [roleModels, setRoleModels] = useState<Record<string, string>>(initial?.providerId === providerId ? initial?.modelMap || {} : {});
  // A manual draft must never replace the selection restored by “返回模型列表”.
  const [manualId, setManualId] = useState<string>();
  const manualModel = manualId !== undefined;
  const [creating, setCreating] = useState(!!window.aurora && !choices.some(p => p.enabled));
  const presets = state.presets;
  const catalogStatus = state.catalog?.syncing ? '正在更新官方目录…' : state.catalog?.warning || `官方目录 · ${state.catalog?.source === 'remote' ? '已同步' : state.catalog?.source === 'cache' ? '本地缓存' : '离线预设'} · ${presets.length} 家`;
  const [draft, setDraft] = useState<Partial<Provider>>(NEW_PROVIDER);
  const [key, setKey] = useState('');
  const [modelIds, setModelIds] = useState('');
  const [busy, setBusy] = useState(false);
  const [clientActionActive, setClientActionActive] = useState(false);
  const [connectionTestActive, setConnectionTestActive] = useState(false);
  const running = useRef(false);
  const [review, setPreview] = useState<any>(null);
  const [claudeLocations, setClaudeLocations] = useState<{ id: string; source: 'standard' | 'msix'; root: string }[]>([]);
  const [claudeLocation, setClaudeLocation] = useState('');
  const [result, setResult] = useState<any>(null);
  const [repairingHistory, setRepairingHistory] = useState(false);
  const retryToken = codex && window.aurora && result?.history?.code === 'CLIENT_HISTORY_BUSY' ? result.history.retryToken : undefined;
  useEffect(() => {
    if (!retryToken || clientActionActive) return;
    let active = true;
    let timer: number;
    let attempts = 0;
    async function retry() {
      setRepairingHistory(true);
      let history;
      try {
        const response = await call('agent.history.retry', { agentId: agent.id, retryToken });
        history = response.ok ? response.history : { status: 'deferred', message: response.message };
      } catch { history = { status: 'deferred', message: '历史暂未处理，请稍后在历史会话中检查。' }; }
      if (!active) return;
      setRepairingHistory(false);
      if (history?.code === 'CLIENT_HISTORY_BUSY' && history.retryToken === retryToken && ++attempts < 24) {
        timer = window.setTimeout(retry, 5000);
        return;
      }
      setResult((current: any) => current?.history?.retryToken === retryToken
        ? { ...current, history: { ...history, retryToken: undefined } } : current);
    }
    timer = window.setTimeout(retry, 5000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [agent.id, retryToken, clientActionActive]);
  const [stateRefreshFailed, setStateRefreshFailed] = useState(false);
  const [stateRefreshBusy, setStateRefreshBusy] = useState(false);
  const [partialConfigFailure, setPartialConfigFailure] = useState<any>(null);
  const [error, setError] = useState('');
  const [backupOffer, setBackupOffer] = useState<{ token: string; scope: string; rebuild: boolean } | null>(null);
  const [desktopDetection, setDesktopDetection] = useState<AgentDetection | null>(null);
  const [recoveryOperation, setRecoveryOperation] = useState<'detect' | 'select' | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const detected = desktopDetection || state.detected[agent.id] || (codingDesktop ? state.detected['chatgpt-desktop'] : undefined);
  const support = agent.support;
  const toast = useToast();
  const provider = choices.find(p => p.id === providerId);
  const desktopClaude = agent.id === 'claude-desktop';
  const quickSetup = !!window.aurora && support === 'automatic';
  const quickPage = quickSetup && step === 0 && !creating;
  const hasLocalModel = provider?.models.some(m => !desktopClaude || isClaudeDesktopModel(m.id));
  const discovery = useModelDiscovery(provider, state.settings.proxy, quickPage && !hasLocalModel);
  const providerModels = discovery.models;
  const [rebuildDamaged, setRebuildDamaged] = useState(true);
  const availableModels = desktopClaude ? providerModels.filter(m => isClaudeDesktopModel(m.id)) : providerModels;
  const excludedModels = providerModels.length - availableModels.length;
  const catalogSelection = availableModels.some(m => m.id === model) ? model : '';
  const returning = resume && resume.providerId === providerId;
  // An explicit quick selection can disappear when the vendor catalog refreshes.
  // Don't silently route this save to an unrelated first model.
  const missingSelection = !!model && !catalogSelection && !manualModel && (returning || quickPage);
  const chosenModel = manualModel ? manualId.trim() : missingSelection ? '' : catalogSelection || availableModels[0]?.id || '';
  const modelIssue = desktopClaude && chosenModel && !isClaudeDesktopModel(chosenModel) ? 'Claude Desktop 需要包含 Claude 型号的模型 ID 或供应商路由。' : '';
  const [editingModel, setEditingModel] = useState<string>();
  const displayModel = editingModel ?? chosenModel;
  const selectedModel = providerModels.find(m => m.id === displayModel)
    ?? (provider && displayModel && providerId !== 'official'
      ? applyContextDefaults(fillModelMetadata({ id: displayModel }, matchingPreset(provider, presets)?.models.find(m => m.id === displayModel)))
      : undefined);
  const selectedContextWindow = selectedModel?.contextWindow;
  const selectedAuthMode = providerId === 'official' ? 'coexist' : codex ? authMode : 'api';
  const coexistUnavailable = selectedAuthMode === 'coexist' && !coexistReady;
  let directEndpointIssue = '';
  if (provider && agent.protocol) {
    try { nativeDirectParameters(provider.baseUrl, agent.protocol); }
    catch (error: any) { directEndpointIssue = error.message || '此 API 地址暂不支持直连，请使用本地网关。'; }
  }
  const directIssue = selectedAuthMode === 'coexist' ? '官方账号共存通过本地网关按模型分流，请保持云桥运行。'
    : support !== 'automatic' ? '此客户端当前提供手动接入参数，请使用网关接入并在客户端填写。'
    : !provider ? '请先选择供应商。'
    : provider.format !== agent.protocol ? '供应商与客户端协议不同，请使用本地网关转换协议。'
    : Object.keys(provider.headers || {}).length ? '此供应商有自定义请求头，当前直连配置不会写入这些请求头，请使用本地网关。'
    : provider.proxy?.trim() ? '此供应商使用独立代理，当前直连配置不会写入代理设置，请使用本地网关。'
    : state.settings.proxy?.trim() ? '云桥已设置网络代理，当前直连配置不会写入代理设置，请使用本地网关。'
    : directEndpointIssue;
  const connectionMode = directIssue ? 'gateway' : mode;
  const gatewayStopped = connectionMode === 'gateway' && state.gateway?.running === false;
  const startLocalGateway = gatewayStopped && !state.settings.lanShare
    && ['127.0.0.1', '::1', 'localhost'].includes(state.settings.gatewayHost);
  const desktopModelHint = 'Claude Desktop 的模型菜单会显示兼容的 Claude 型号，所选默认模型排在首位。'
    + (excludedModels ? ` 供应商目录中另有 ${excludedModels} 项未识别为 Claude 型号。` : '');
  const canSetPermissions = codex || agent.id === 'claude-code';
  const modelMap = agent.id === 'claude-code'
    ? Object.fromEntries(claudeRoles.filter(role => roleModels[role]).map(role => [role, roleModels[role]])) : {};
  const missingRole = Object.entries(modelMap).find(([, id]) => !providerModels.some(m => m.id === id));
  const payload = { agentId: agent.id, providerId, model: chosenModel, mode: connectionMode, authMode: selectedAuthMode, permissionMode: canSetPermissions ? permissionMode : 'preserve', skipOnboarding: agent.id === 'claude-code' && skipOnboarding,
    ...(agent.id === 'claude-desktop' && claudeLocation ? { claudeLocation } : {}),
    ...(Object.keys(modelMap).length ? { modelMap } : {}) };
  const testRevision = JSON.stringify([provider?.name, provider?.enabled, provider?.baseUrl, provider?.format, provider?.proxy, provider?.headers, provider?.apiKeys?.map(k => [k.id, k.enabled, k.key, k.hasKey, k.weight]), state.settings.proxy, state.gatewayUrl, state.settings.gatewayHost, state.settings.gatewayPort, state.settings.gatewayToken]);
  const previewScope = JSON.stringify([payload, testRevision, coexistUnavailable]);
  const latestScope = useRef(previewScope);
  React.useLayoutEffect(() => { latestScope.current = previewScope; }, [previewScope]);
  const preview = review?.scope === previewScope ? review : null;
  const rebuilding = preview?.files?.some((file: any) => file.rebuilt === true);
  const historyPreview = codex ? preview?.history : undefined;
  const preservedHistory = historyPreview?.preserved || 0;
  const skippedHistory = historyPreview?.skipped || 0;
  const historyNotes = [...new Set<string>([...(historyPreview?.skippedReasons || []), ...(historyPreview?.warnings || [])])];
  function clearSelectionFeedback() { setPreview(null); setBackupOffer(null); }
  useEffect(() => {
    if (step === 2 && !result && !preview) {
      setPreview(null); setStep(provider?.enabled ? 1 : 0);
      setError('连接参数已变化，请重新预览。');
    }
  }, [step, result, preview, provider?.enabled]);
  useEffect(() => {
    if (mode === 'direct' && directIssue) {
      setMode('gateway'); setPreview(null);
      setStep(current => current === 2 ? 1 : current);
    }
  }, [mode, directIssue]);
  async function run(task: () => Promise<void>) { if (running.current) return; running.current = true; setBusy(true); setError(''); try { await task(); } catch (e: any) { setError(e.message || String(e)); } finally { running.current = false; setBusy(false); } }
  function selectProvider(next: Provider, created = false) {
    if (next.id !== providerId || created) {
      setRoleModels({}); setModel(''); setManualId(undefined); setEditingModel(undefined);
    }
    setProviderId(next.id);
    if (next.id === 'official') { setAuthMode('coexist'); setMode('gateway'); }
    if (quickSetup && next.id !== 'official') discovery.fetch(next.id, created);
    else discovery.clear();
    clearSelectionFeedback(); setError('');
  }
  async function saveNew() {
    if (!draft.name?.trim()) throw new Error('请填写供应商名称');
    try { const u = new URL(draft.baseUrl || ''); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); } catch { throw new Error('请填写有效的 http(s) API 地址'); }
    const normalized = { ...draft, name: draft.name.trim(), baseUrl: draft.baseUrl!.trim() };
    const preset = matchingPreset(normalized, presets);
    const ids = new Set(modelIds.split(/[\r\n,，]+/).map(id => id.trim()).filter(Boolean));
    const models = [...ids].map(id => preset?.models.find(m => m.id === id) || { id });
    const saved = await call<Provider>('provider.save', { ...normalized, models, enabled: true, apiKeys: [{ id: crypto.randomUUID(), label: '默认密钥', key: key.trim(), enabled: true, weight: 1 }], priority: 10 });
    // Keep the saved identity even if discovery or the subsequent state refresh fails.
    if (quickSetup) {
      setJustSaved(saved); setDraft(NEW_PROVIDER); setKey(''); setModelIds('');
      selectProvider(saved, true); setCreating(false);
      void reload().catch(() => false);
      return;
    }
    setDraft(saved);
    let discovered: any = null;
    if (key.trim() || !models.length) {
      try { discovered = await call('provider.models', { providerId: saved.id }); }
      catch (e: any) { discovered = { ok: false, message: e.message || '模型同步失败' }; }
    }
    await reload();
    setDraft(NEW_PROVIDER); setKey(''); setModelIds('');
    setProviderId(saved.id); setModel(saved.models[0]?.id || discovered?.models?.[0]?.id || ''); setRoleModels({}); setManualId(undefined); clearSelectionFeedback(); setCreating(false); setStep(1);
    if (discovered?.ok === false) setError(`供应商已保存，模型列表暂未同步：${discovered.message || '请稍后重试'}。可继续选择已有模型或手动输入模型 ID。`);
  }
  async function ensureSelectedModel() {
    if (coexistUnavailable) throw new Error('官方登录或模型列表已不可用。请重新登录并加载官方模型，或返回供应商选择页取消共存。');
    if (!provider?.enabled) throw new Error('供应商已删除或停用，请返回上一步重新选择。');
    if (missingRole) throw new Error(missingRole[0] + ' 对应的模型已不在供应商目录中，请重新选择或改为跟随默认模型。');
    if (modelIssue) throw new Error(modelIssue);
    if (!chosenModel) throw new Error('请选择模型或手动填写模型 ID。');
    if (providerId === 'official') return;
    const missing = [...new Set([chosenModel, ...Object.values(modelMap)])].filter(id => !provider.models.some(m => m.id === id));
    for (const modelId of missing) {
      if (!window.aurora) throw new Error('请在电脑端先保存此模型 ID');
      const manual = manualModel && modelId === chosenModel;
      if (!manual && !discovery.token) throw new Error('模型已变化，请重新获取模型列表。');
      const saved = await call('provider.model.add', { providerId, modelId, ...(!manual ? { discoveryToken: discovery.token } : {}) });
      if (saved?.ok === false) throw new Error(saved.message || '模型保存失败');
    }
    if (missing.length) await reload().catch(() => false);
  }
  async function prepare(backupRecoveryToken?: string, quick = false) {
    const checkSelection = () => {
      if (!alive.current || latestScope.current !== previewScope) throw new Error('连接参数已变化，请核对当前选择后再保存。');
    };
    await ensureSelectedModel();
    checkSelection();
    if (quick && startLocalGateway) {
      // The main process rechecks the listener after any queued changes.
      // An offline gateway must not block saving ordinary API configurations.
      try { await call('gateway.start', { localOnlyIfStopped: true }); } catch { /* connect reports the live status */ }
      checkSelection();
    }
    let selection = { ...payload, ...(quick ? { quickSetup: true } : {}), ...(backupRecoveryToken ? { backupRecoveryToken } : {}) };
    setBackupOffer(null);
    let r = await call('agent.preview', selection);
    checkSelection();
    // Only retry a read-only plan, never a write. Recovery tokens bind the
    // selection and the original file contents to the second preview.
    const rebuild = quick && rebuildDamaged && !r.ok && r.canRebuildConfig === true && !r.configApplied
      && !r.partialConfig && !r.pendingReapply && typeof r.backupRecoveryToken === 'string' && !!r.backupRecoveryToken;
    if (rebuild) {
      selection = { ...selection, backupRecoveryToken: r.backupRecoveryToken };
      r = await call('agent.preview', selection);
      checkSelection();
    }
    if (!r.ok) {
      if (agent.id === 'claude-desktop' && Array.isArray(r.claudeLocations)) {
        setClaudeLocations(r.claudeLocations);
        setClaudeLocation('');
      }
      if (typeof r.backupRecoveryToken === 'string') setBackupOffer({ token: r.backupRecoveryToken, scope: previewScope, rebuild: r.canRebuildConfig === true });
      throw new Error(r.message || '无法生成配置预览');
    }
    const plan = { ...r, selection, scope: previewScope };
    if (quick) {
      if (typeof r.revision !== 'string' || !r.revision || !r.files?.length) throw new Error('配置内容尚未核对，请打开高级配置重新预览。');
      if (!!rebuild !== r.files.some((f: any) => f.rebuilt === true)) throw new Error('待重建的配置已变化，请打开高级配置重新预览。');
      await apply(plan);
      return;
    }
    setBackupOffer(null); setPreview(plan); setStep(2);
  }
  async function recoverDesktop(operation: 'detect' | 'select') {
    const priorError = error;
    setRecoveryOperation(operation); setPreview(null);
    try {
      if (operation === 'select') {
        const response = await call<{ ok: boolean; canceled?: boolean; detected?: AgentDetection; message?: string }>('agent.desktop.select', { agentId: 'chatgpt-desktop' });
        if (!alive.current) return;
        if (response.canceled) { setError(priorError); return; }
        if (response.detected) setDesktopDetection(response.detected);
        if (!response.ok) throw new Error(response.message || '未能选择客户端程序，请重新选择实际安装的主程序');
      } else {
        const response = await call<Record<string, AgentDetection>>('agent.detect');
        if (!alive.current) return;
        const found = response['chatgpt-desktop'] || response[agent.id];
        if (!found || typeof found.installed !== 'boolean') throw new Error('未获得桌面客户端检测结果，请稍后重试');
        setDesktopDetection(found);
      }
      await reload();
      if (alive.current) await prepare();
    } finally { if (alive.current) setRecoveryOperation(null); }
  }
  async function apply(plan = preview) {
    let r: any;
    try {
      r = await call('agent.connect', { ...plan.selection, revision: plan.revision });
      if (!r.ok) {
        if (r.configApplied === true) setPartialConfigFailure(r);
        setBackupOffer(typeof r.backupRecoveryToken === 'string' ? { token: r.backupRecoveryToken, scope: previewScope, rebuild: false } : null);
        throw new Error(r.message || '应用失败');
      }
    }
    catch (error) { setPreview(null); setStep(plan.selection.quickSetup ? 0 : 1); throw error; }
    setResult({ ...r, savedModel: plan.selection.model, savedProvider: provider?.name,
      rebuilt: plan.files?.filter((f: any) => f.rebuilt).map((f: any) => f.path),
      notices: plan.selection.quickSetup ? plan.warnings : [] });
    let refreshed = false;
    try { refreshed = await reload(); } catch { /* Keep the committed configuration visible. */ }
    setStateRefreshFailed(!refreshed);
    toast.push('客户端配置已保存', 'ok');
  }
  async function refreshCommittedState() {
    if (stateRefreshBusy) return;
    setStateRefreshBusy(true);
    try { setStateRefreshFailed(!(await reload())); }
    catch { setStateRefreshFailed(true); }
    finally { setStateRefreshBusy(false); }
  }
  if (support === 'unsupported' && !codingDesktop) return <Modal title={agent.name} sub="客户端兼容性说明" onClose={onClose} foot={<><Btn onClick={onClose}>关闭</Btn>{agent.docsUrl && <Btn variant="primary" onClick={() => call('app.openExternal', { url: agent.docsUrl })}>打开官方说明 ↗</Btn>}</>}><div className="compatibility-info"><ClientMark id={agent.id} name={agent.name} /><h2>通过官方账号使用此客户端</h2><p>{agent.supportNote || agent.description}</p><p>如需自定义供应商，可选择支持自定义 API 的编程客户端或 API 工具。</p></div></Modal>;
  if (signIn) return <OfficialAccountDialog kind={officialKind(agent.id)!} agentId={agent.id} state={state} reload={reload} onClose={onClose} />;
  return <Modal title={`配置 ${agent.name}`} sub={result ? '配置已保存' : quickSetup && step === 0 ? '选择供应商和模型即可保存。需要查看差异或测试连接时，可打开高级配置。' : '选择供应商和模型，预览后再应用到客户端。'} onClose={() => { if (!busy && !clientActionActive && !repairingHistory) onClose(); }} width={800} foot={<div style={{ width: '100%', minWidth: 0 }}>
    <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
      <Btn variant="ghost" disabled={busy || clientActionActive || repairingHistory} onClick={onClose}>{result ? '完成' : '取消'}</Btn>
      {!result && step > 0 && <Btn disabled={busy || connectionTestActive || clientActionActive} onClick={() => { setStep(step - 1); clearSelectionFeedback(); setError(''); }}>上一步</Btn>}
      {!result && quickPage && <>
        <Btn disabled={busy || !provider?.enabled} onClick={() => { clearSelectionFeedback(); setError(''); setStep(1); }}>高级配置</Btn>
        <Btn variant="primary" disabled={busy || !provider?.enabled || coexistUnavailable || !chosenModel || !!modelIssue || !!missingRole || !!partialConfigFailure || (!!claudeLocations.length && !claudeLocation)}
          onClick={() => run(() => prepare(undefined, true))}>{busy ? '正在保存配置…' : '保存并应用'}</Btn>
      </>}
      {!result && !quickPage && step === 0 && <Btn variant="primary" disabled={busy || (!creating && !provider?.enabled)} onClick={() => run(async () => { if (creating) await saveNew(); else setStep(1); })}>{busy ? '保存中…' : creating ? quickSetup ? '保存并获取模型 →' : '保存并选模型 →' : '下一步：选择模型 →'}</Btn>}
      {!result && step === 1 && <Btn variant="primary" disabled={busy || connectionTestActive || clientActionActive || coexistUnavailable || !chosenModel || !!modelIssue} onClick={() => run(prepare)}>{busy ? '生成预览…' : '预览配置 →'}</Btn>}
      {!result && step === 2 && preview && support === 'automatic' && <Btn variant="primary" disabled={busy} onClick={() => run(apply)}>{busy ? '正在保存配置…' : rebuilding ? '备份并全新写入' : '保存配置'}</Btn>}
    </div></div>}>
    {!result && !(quickSetup && step === 0) && <div className="wizard-steps">{['连接供应商', '选择模型', '预览并应用'].map((name, i) => <div key={name} className={step === i ? 'active' : step > i ? 'done' : ''}><span>{step > i ? '✓' : i + 1}</span>{name}</div>)}</div>}
    {(error || partialConfigFailure?.configApplied && !result) && <div className="notice warning" role="alert">{error}
      {partialConfigFailure?.configApplied === true && <div className="config-preview" role="status">
        <p><b>{partialConfigFailure.partialConfig ? '客户端配置可能已部分写入，云桥没有自动恢复。' : '客户端配置已经写入，但云桥连接记录未完成保存。'}</b>{partialConfigFailure.partialConfig ? '' : '云桥不会自动回滚已写入配置。'}请先退出目标客户端并保留备份。需要恢复时，对照已写入文件清单和备份记录，手动将原文件副本复制回对应位置；不要重复提交配置。</p>
        {Array.isArray(partialConfigFailure.appliedFiles) && partialConfigFailure.appliedFiles.some((file: unknown) => typeof file === 'string') && <details><summary>查看已写入的文件</summary>{partialConfigFailure.appliedFiles.filter((file: unknown): file is string => typeof file === 'string').map((file: string, index: number) => <p className="mono muted" key={`${file}-${index}`}>{file}</p>)}</details>}
        {typeof partialConfigFailure.failedFile === 'string' && <p>失败路径 <span className="mono muted">{partialConfigFailure.failedFile}</span></p>}
        {(typeof partialConfigFailure.backup === 'string' || typeof partialConfigFailure.backupPath === 'string') && <details><summary>查看原始配置备份清单位置</summary><p className="mono muted">{partialConfigFailure.backup || partialConfigFailure.backupPath}</p></details>}
        {partialConfigFailure.partialConfig && <p>清单中 backup 为 null 且 originalAbsent 为 true 的文件在接入前不存在。请先核对是否有新内容，再决定是否将它移出配置目录。重新配置前请记下本次清单位置。</p>}
        {partialConfigFailure.pendingReapply === true && <p>云桥连接记录尚未完成保存。检查或手动恢复配置后，请重新检测客户端状态，再预览并应用。</p>}
      </div>}
      {(step === 1 || quickPage) && backupOffer?.scope === previewScope && <div>
        {backupOffer.rebuild
          ? <p>可以为无法合并的文件生成全新配置。先查看预览，确认保存时才会备份和写入。</p>
          : <p>若要沿用当前配置，可另建恢复点。旧备份文件会保留。今后恢复本轮接入时，将还原到这次保存前的配置。</p>}
        <Btn disabled={busy || connectionTestActive} onClick={() => run(() => prepare(backupOffer.token))}>{backupOffer.rebuild ? '预览全新配置' : '备份当前配置并重新预览'}</Btn>
      </div>}
    </div>}
    <fieldset className={quickPage ? 'quick-setup' : undefined} disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
    {result ? <div className="connection-success"><span><Ico name="check" size={32} /></span><h2>配置已保存，重启客户端后生效</h2>{result.message && result.message !== '配置已保存，重启客户端后生效' && <p>{result.message}</p>}{result.rebuilt?.length > 0 && <div className="notice warning">已备份并重建无法合并的文件。原文件的设置保留在备份中。{result.rebuilt.join('、')}</div>}{result.notices?.map((notice: string, index: number) => <p className="hint" key={index}>{notice}</p>)}{partialConfigFailure?.backup && partialConfigFailure.backup !== result.backup && <details className="config-preview"><summary>查看此前部分写入时的备份清单</summary><p className="mono muted">{partialConfigFailure.backup}</p></details>}{result.backup && <details className="config-preview"><summary>查看配置备份清单位置</summary><p className="mono muted">{result.backup}</p></details>}{stateRefreshFailed && <div className="notice warning" role="alert"><span>配置已保存，但页面状态暂未刷新。可以重试读取当前状态，无需重复提交配置。</span><Btn size="sm" disabled={stateRefreshBusy} onClick={() => void refreshCommittedState()}>{stateRefreshBusy ? '正在读取…' : '重试读取状态'}</Btn></div>}{retryToken && <p role="status">{repairingHistory ? '正在检查历史会话…' : '请先退出使用此配置的 Codex CLI 和桌面客户端。保持本页打开，云桥将在两分钟内自动重试历史修复。'}</p>}{codex && result.history && <details className="config-preview" aria-label="历史会话处理结果"><summary>{result.history.status === 'completed' ? '历史处理已完成 · 查看详情' : result.history.status === 'failed' ? '历史处理未完成 · 配置已保存' : '历史稍后处理 · 配置已保存'}</summary><div role="status">
      {result.history.status === 'completed' ? <>
        <p>已备份 {result.history.backedUp} 个会话文件{typeof result.history.indexBackedUp === 'number' ? `和 ${result.history.indexBackedUp} 个索引数据库` : ''}。</p>
        <p>已修复 {result.history.repaired} 个会话，{result.history.unchanged} 个无需修改。</p>
        {result.history.preserved > 0 && <p>{result.history.preserved} 条未找到原文件的会话索引已随数据库备份并原样保留；未补建会话内容。</p>}
        {result.history.skipped > 0 && <p>{result.history.skipped} 个会话未修复，已完整备份并原样保留。</p>}
        {!result.history.skipped && result.history.skippedReasons?.length > 0 && <p>无法核验的历史索引已完整备份并原样保留，未修改其中的会话内容。</p>}
        {result.history.skippedReasons?.length > 0 && <details><summary>查看未修复原因</summary>{result.history.skippedReasons.map((reason: string, index: number) => <p key={index}>{reason}</p>)}</details>}
      </> : <p>{result.history.message || '历史处理暂未完成，已保存的客户端配置不受影响。'}</p>}
      {result.history.backupPath && <details><summary>{result.history.status === 'completed' ? '查看历史备份位置' : '查看历史处理记录位置'}</summary><p className="mono muted">{result.history.backupPath}</p></details>}
    </div></details>}{payload.authMode === 'coexist' && <p>重启客户端后，在模型菜单选择“官方”或对应供应商。切换服务建议新建会话，避免不同供应商的加密上下文不兼容。</p>}<div className="review-summary"><b>{result.savedProvider}</b><span>→</span><code>{result.savedModel}</code></div>{result.path && <p className="mono muted">{result.path}</p>}</div> : <>
      {step === 0 && <>
        <div className="account-options">
        {window.aurora && officialKind(agent.id) && <button className="official-shortcut" disabled={busy} onClick={() => setSignIn(true)}><Ico name="user" size={15} />{previouslyManaged ? '切回官方账号' : '官方账号登录'}<span className="grow" />无需 API 密钥 →</button>}
        {codex && <div className="notice"><Ico name="user" size={18} /><div className="grow">
          {(coexistReady || coexistUnavailable) && <label className="checkbox-label"><input type="checkbox" aria-label="保留官方账号并与第三方模型共存" checked={selectedAuthMode === 'coexist'} disabled={providerId === 'official'} onChange={e => { setAuthMode(e.target.checked ? 'coexist' : 'api'); if (e.target.checked) setMode('gateway'); clearSelectionFeedback(); setError(''); }} />保留官方账号并与第三方模型共存</label>}
          <p className="hint">{selectedAuthMode === 'coexist' ? '共存模式保留官方账号身份；第三方服务仅使用你配置的供应商密钥。' : 'API 模式保留官方登录文件，但桌面账号显示可能变化，官方聊天及云功能可能暂不可用；需要这些功能时，请使用共存模式。'}</p>
        </div></div>}
        </div>
        {codex && authMode === 'coexist' && state.codexCoexist?.warnings.map((message, i) => <div className="notice warning" key={i}>{message}</div>)}
        {!window.aurora && !state.providers.some(p => p.enabled) && <div className="notice">请先在电脑桌面端添加并启用供应商，再从这里选择客户端连接。</div>}
        <div className="wizard-toggle"><button className={!creating ? 'selected' : ''} disabled={!choices.length} onClick={() => setCreating(false)}>使用已有供应商</button><button className={creating ? 'selected' : ''} disabled={!window.aurora} onClick={() => { setCreating(true); discovery.clear(); setError(''); }}><Ico name="plus" size={14} />添加供应商</button></div>
        {creating ? <div className="provider-inline-form">
          <Field label="从厂商预设开始" hint={catalogStatus}><PresetPicker presets={presets} value={draft.presetId} onChange={p => { setKey(''); if (!p) { setDraft(NEW_PROVIDER); setModelIds(''); return; } setDraft({ name: p.nameZh || p.name, presetId: p.id, baseUrl: p.baseUrl, format: p.format, models: p.models, color: p.color, icon: p.icon }); setModelIds(p.models.map(m => m.id).join('\n')); }} /></Field>
          <div className="grid cols-2"><Field label="供应商名称"><input aria-label="供应商名称" className="input" value={draft.name || ''} onChange={e => setDraft({ ...draft, name: e.target.value })} placeholder="例如：我的 DeepSeek" /></Field><Field label="API 协议"><select aria-label="API 协议" className="select" value={draft.format} onChange={e => setDraft({ ...draft, format: e.target.value as any })}>{Object.entries(PROTOCOL_TEXT).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></Field></div>
          <Field label="API 地址"><input aria-label="API 地址" className="input mono" value={draft.baseUrl || ''} onChange={e => setDraft({ ...draft, baseUrl: e.target.value })} placeholder="填写供应商提供的 API 地址" /></Field>
          <Field label="API Key" hint="密钥只保存在本机；无需认证的本地服务可以留空。"><input aria-label="API Key" className="input mono" type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} placeholder="输入你的 API Key" /></Field>
          <Field label="模型 ID" hint="保存后会尝试同步模型，并保留这里填写的模型。手动填写时每行一个，或用逗号分隔。"><textarea aria-label="模型 ID" className="textarea mono" rows={3} value={modelIds} onChange={e => setModelIds(e.target.value)} placeholder="留空自动读取，或填写实际模型 ID" /></Field>
        </div> : <div className="provider-choices">{choices.map(p => <button className={`provider-choice ${providerId === p.id ? 'selected' : ''}`} key={p.id} disabled={!p.enabled} onClick={() => selectProvider(p)}><span className="vendor-avatar" style={{ color: p.color || 'var(--accent)' }}>{p.name.slice(0, 1)}</span><div><b>{p.name}</b><small>{p.id === 'official' ? '使用官方登录 · ' : ''}{p.models.length} 个模型 · {PROTOCOL_TEXT[p.format]}{!p.enabled ? p.id === 'official' ? ' · 请先在官方客户端加载模型' : ' · 已停用' : ''}</small></div><span className="choice-radio">{providerId === p.id ? '●' : '○'}</span></button>)}</div>}
      </>}
      {coexistUnavailable && !creating && <p role="alert">官方登录或模型列表已不可用。请重新登录并加载官方模型，或{step === 1 && '返回上一步，'}选择第三方供应商并取消共存。</p>}
      {(step === 1 || quickPage && provider?.enabled) && <>
        {agent.id === 'claude-desktop' && claudeLocations.length > 0 && (
          <Field label="Claude 配置位置" hint="请对照 Claude 第三方模型设置中的目录。只会备份和修改所选位置，其他版本保持原样。">
            <select aria-label="Claude 配置位置" className="select" value={claudeLocation} disabled={busy}
              onChange={e => { setClaudeLocation(e.target.value); setError(''); clearSelectionFeedback(); }}>
              <option value="" disabled>选择实际使用的 Claude 版本</option>
              {claudeLocations.map(item => <option key={item.id} value={item.id}>{item.source === 'msix' ? '商店版' : '普通版'} · {item.root}</option>)}
            </select>
            {claudeLocation && <p className="hint" style={{ overflowWrap: 'anywhere' }}>{claudeLocations.find(item => item.id === claudeLocation)?.root}</p>}
          </Field>
        )}
        {step === 1 && <>
        {returning && <div className="notice"><div><b>上次中转 · {provider?.name}</b>
          <p>已带入上次选择，请核对模型和接入方式。预览并保存后才会切换，使用供应商当前的密钥。</p>
          {resume.mode !== connectionMode && <p role="alert">上次使用直连，当前条件只允许通过网关连接。{directIssue}</p>}
          {!chosenModel && !manualModel && <p role="alert">上次模型已不在列表中，请重新选择。</p>}
        </div></div>}
        {codingDesktop && <DesktopSetupRecovery agent={agent} detected={detected} platform={state.platform} busy={busy} operation={recoveryOperation} canPreview={!!chosenModel} onDetect={() => { void run(() => recoverDesktop('detect')); }} onSelect={() => { void run(() => recoverDesktop('select')); }} />}
        <div className="review-summary"><b>{provider?.name}</b><span className="chip">{PROTOCOL_TEXT[provider?.format || '']}</span><span className="grow" /><Btn size="sm" disabled={busy || providerId === 'official'} onClick={() => run(async () => { const r = await call('provider.models', { providerId }); if (!r.ok) throw new Error(r.message); await reload(); discovery.clear(); toast.push(`模型已同步，新增 ${r.added || 0} 个`, 'ok'); })}><Ico name="refresh" size={12} />同步模型</Btn></div>
        </>}
        {quickPage && <div className="quick-models">
          <b>{desktopClaude ? '选择默认模型' : '选择模型'} <span className="muted"> · {provider?.name}</span></b>
          {providerId !== 'official' && <Btn size="sm" disabled={discovery.loading} onClick={() => discovery.fetch(providerId)}><Ico name="refresh" size={12} />{discovery.loading ? '获取中…' : '获取模型列表'}</Btn>}
        </div>}
        {discovery.warning && <p className="hint" role="alert">{discovery.warning}</p>}
        {quickPage && missingSelection && <p className="hint" role="alert">所选模型已不在列表中，请重新选择。</p>}
        <Field label={agent.id === 'claude-desktop' ? '选择默认模型' : '选择模型'} hint={agent.id === 'claude-desktop' ? desktopModelHint : undefined}><select aria-label="选择模型" className="select" disabled={manualModel} value={chosenModel} onChange={e => { setModel(e.target.value); clearSelectionFeedback(); }}><option value="" disabled>请选择模型</option>{availableModels.map(m => <option key={m.id} value={m.id}>{m.displayName || m.id}{agent.id === 'claude-desktop' && m.displayName && m.displayName !== m.id ? ` (${m.id})` : ''}{m.contextWindow ? ` · ${fmtCtx(m.contextWindow)} 上下文` : ''}</option>)}</select></Field>
        {step === 1 && codex && <div><ContextCompactHint value={selectedContextWindow} id="client-context-compact-hint" /><p className="hint">应用时按上下文的 90% 同步默认自动压缩阈值，重启客户端后生效。其他压缩策略与实际触发时机由客户端决定。</p></div>}
        {providerId !== 'official' && <>
          {!!availableModels.length && <Btn size="sm" onClick={() => { setManualId(manualModel ? undefined : ''); clearSelectionFeedback(); }}>{manualModel ? '返回模型列表' : '手动输入其他模型 ID'}</Btn>}
          {(manualModel || !availableModels.length) && <Field label="手动模型 ID" hint="请填写供应商提供的准确 ID，应用配置时会保存到该供应商。"><input className="input mono" aria-label="手动模型 ID" value={manualId ?? ''} onFocus={() => { if (!manualModel) setManualId(''); setEditingModel(chosenModel); }} onBlur={() => setEditingModel(undefined)} onChange={e => { setManualId(e.target.value); clearSelectionFeedback(); }} placeholder="填写该服务实际提供的模型 ID" /></Field>}
          {modelIssue && <p className="hint" role="alert">{modelIssue}</p>}
        </>}
        {quickPage && <div className="quick-summary">
          {gatewayStopped && <p>{startLocalGateway ? '网关已停止，保存时将尝试启动本机网关。' : '网关已停止，请在运行概览手动启动网关。'}</p>}
          <p>{connectionMode === 'direct' ? '直连供应商，将地址和密钥写入客户端。' : '通过本地网关接入，使用时请保持云桥运行。'}
            {codex && 'Codex CLI 与桌面端共享配置，保存后自动尝试修复历史会话索引。'}</p>
          {canSetPermissions && permissionMode === 'full-access' && <p role="alert">当前为高级权限，命令无需逐次批准。可在高级配置中更改。</p>}
          {!!Object.keys(modelMap).length && <p>已自定义 Claude 模型分工。{missingRole && '有模型已不可用，请在高级配置中重新选择。'}</p>}
          <label className="checkbox-label"><input type="checkbox" checked={rebuildDamaged} onChange={e => setRebuildDamaged(e.target.checked)} />先备份，无法合并的文件按新配置重建</label>
          <p>{rebuildDamaged ? '可读取的个人设置会保留。重建文件中的原设置仅保留在备份中。' : '仍会先备份配置。遇到损坏文件时暂停，请核对预览后再决定。'}</p>
        </div>}
      </>}
      {step === 1 && <>
        {displayModel && <div className="model-feature-row">{Object.entries(selectedModel?.capabilities || {}).filter(([, v]) => v).map(([k]) => <span className="chip" key={k}>{({ tools: '工具调用', vision: '视觉理解', thinking: '深度思考' } as any)[k] || k}</span>)}</div>}
        <Field label="接入方式" hint={directIssue || '协议一致时可直连；需要协议转换、多密钥轮换或网关统计时使用本地网关。'}><select className="select" aria-label="接入方式" value={connectionMode} onChange={e => { setMode(e.target.value as 'gateway' | 'direct'); clearSelectionFeedback(); }}><option value="gateway">本地网关（推荐）</option><option value="direct" disabled={!!directIssue}>直连供应商</option></select></Field>
        <div className="notice"><Ico name="route" size={18} /><div><b>{connectionMode === 'direct' ? '客户端直接请求供应商' : '通过本地网关连接'}</b><p>{connectionMode === 'direct' ? '将供应商 API 地址、首个已启用的 Key 和模型 ID 写入客户端配置。客户端直接请求该供应商，配置加载后无需保持云桥运行。' : selectedAuthMode === 'coexist' ? '配置指向本地共存入口，云桥按模型分别使用官方登录或所选供应商的 Key 发送请求；使用期间保持云桥运行。' : '将本地网关地址和令牌写入客户端配置，云桥再使用所选供应商的 URL 与 Key 转发请求并转换协议；使用期间保持云桥运行。'}</p></div></div>
        {canSetPermissions && <Field label="客户端执行权限" hint={permissionMode === 'full-access' ? '开启后可执行命令并修改沙箱外的文件，不再逐项请求批准。仅对信任的工作内容使用；预览后应用。' : '保留客户端现有的审批与文件访问设置；不会关闭此前开启的高级权限。'}><select className="select" aria-label="客户端执行权限" value={permissionMode} onChange={e => { setPermissionMode(e.target.value as 'preserve' | 'full-access'); clearSelectionFeedback(); }}><option value="preserve">保留现有权限（推荐）</option><option value="full-access">高级权限 · 免逐次批准</option></select></Field>}
        {canSetPermissions && previous?.connected && <ClientPermissions agent={agent} onActiveChange={setClientActionActive} onRestored={async () => { setPermissionMode('preserve'); setPreview(null); await reload(); }} />}
        {selectedAuthMode === 'api' && (codex || agent.id === 'claude-code') && <p className="hint">使用有效 API Key 接入，无需登录官方账号；上游服务仍需有效密钥和可用额度。</p>}
        {agent.id === 'claude-code' && <details open={!!missingRole || undefined}>
          <summary>分别设置 Opus、Sonnet 和 Haiku 模型{Object.keys(modelMap).length ? '（已自定义）' : ''}</summary>
          <p className="hint">默认跟随上方选择的模型。可为每个角色指定当前供应商的其他模型。</p>
          {claudeRoles.map(role => <Field key={role} label={role}>
            <select className="select" aria-label={role + ' 模型'} value={roleModels[role] || ''}
              onChange={event => { setRoleModels({ ...roleModels, [role]: event.target.value }); clearSelectionFeedback(); }}>
              <option value="">跟随默认模型</option>
              {roleModels[role] && !providerModels.some(m => m.id === roleModels[role]) && <option disabled value={roleModels[role]}>{roleModels[role]}（请重新选择）</option>}
              {providerModels.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
            </select>
          </Field>)}
        </details>}
        {agent.id === 'claude-code' && <div><label className="checkbox-label"><input type="checkbox" checked={skipOnboarding} onChange={e => { setSkipOnboarding(e.target.checked); clearSelectionFeedback(); }} />跳过首次登录引导（API 接入）</label><p className="hint">适用于首次启动仍进入登录引导的 Claude Code 版本；应用时备份引导设置。受组织管理的登录要求以客户端策略为准。</p></div>}
      </>}
      {step === 2 && preview && <>
        <div className="review-summary"><b>{agent.name}</b><span>→</span><b>{provider?.name}</b><span>→</span><code>{chosenModel}</code><span className="chip">{preview.selection.mode === 'direct' ? '直连供应商' : '本地网关'}</span></div>
        {historyPreview && <details className="config-preview" aria-label="历史会话辅助处理"><summary>历史会话 · 保存配置后尝试处理</summary>
          <p>先保存并备份客户端配置，再尝试备份和整理历史；客户端运行中或历史处理失败，都不影响配置保存。</p>
          {historyPreview.status === 'deferred' ? <p>{historyPreview.message || '历史将在不影响当前客户端的情况下另行处理。'}</p> : <>
            {typeof historyPreview.total === 'number' && <p>共 {historyPreview.total} 个会话记录 · {historyPreview.repairable} 个可修复 · {historyPreview.unchanged} 个无需修改{preservedHistory ? ` · ${preservedHistory} 条索引原样保留` : ''}{skippedHistory ? ` · ${skippedHistory} 个备份后跳过修复` : ''}。</p>}
            {typeof historyPreview.filesToBackUp === 'number' && <p>预计处理 {historyPreview.filesToBackUp} 个会话文件和 {historyPreview.indexDatabasesToBackUp || 0} 个索引数据库，完成情况以保存后的结果为准。</p>}
            {historyNotes.length > 0 && <details><summary>查看历史说明</summary>{historyNotes.map((note, index) => <p key={index}>{note}</p>)}</details>}
          </>}
        </details>}
        {preview.warnings?.map((w: string, i: number) => <div className="notice warning" key={i}>{w}</div>)}
        {rebuilding ? <div className="notice warning" role="alert"><div>
          <b>仅重建以下无法合并的文件</b>
          {preview.files.filter((file: any) => file.rebuilt).map((file: any) => <p className="mono" key={file.path}>{file.path}</p>)}
          <p>这些文件中的原有设置（包括插件、权限和自定义模型）不会自动迁入。其余配置按预览合并。保存时先备份并核对原文件，备份失败则不替换。恢复备份也会带回原文件中的错误。</p>
          {preview.selection.permissionMode === 'full-access' && <p>已选择完全访问。如果旧文件无法解析，将无法单独恢复原执行权限。可返回上一步改为保留权限。</p>}
        </div></div> : agent.supportNote && <p className="muted">{agent.supportNote}</p>}
        {!state.detected[agent.id]?.installed && agent.downloads?.current?.startsWith('https://') &&
          <a href={agent.downloads.current} target="_blank" rel="noreferrer">官方安装入口 ↗</a>}
        {preview.files?.map((f: any) => <details className="config-preview" key={f.path} open><summary>{f.rebuilt ? '全新写入' : f.existed ? '修改' : '新建'} · {f.path}</summary><div className="preview-columns"><div><label>当前配置</label><pre>{f.existed ? f.before || '空文件' : '此文件尚不存在'}</pre></div><div><label>应用后</label><pre>{f.after}</pre></div></div></details>)}
        {support === 'manual' && <ManualClientGuide agent={agent} preview={preview} selection={preview.selection} platform={state.platform} modelContextWindow={provider?.models.find(m => m.id === chosenModel)?.contextWindow} />}
        {support === 'automatic' && <div className="notice"><Ico name="shield" size={17} /><span>应用前自动备份原配置。{preview.requiresRestart ? '完成后请重启客户端。' : '配置生效方式以客户端为准。'}</span></div>}
      </>}
    </>}
    {!result && <div hidden={step !== 1}><ClientConnectionTests {...payload} disabled={busy || !chosenModel || !!modelIssue} selectionRevision={testRevision} prepare={ensureSelectedModel} onActiveChange={setConnectionTestActive} /></div>}
    </fieldset>
    {result && <div className="client-restart-success"><h3>{agent.category === 'cli' ? '打开新终端，加载新配置' : '最后一步：重新启动客户端'}</h3><p className="hint">{connectionMode === 'gateway' ? '使用期间保持云桥运行。' : '直连供应商，加载配置后无需保持云桥运行。'}{'保存工作后重新启动客户端，即可加载新配置。'}</p><fieldset className="client-tools" disabled={repairingHistory} style={{ border: 0, padding: 0 }}><ClientRestart agent={agent} primary onActiveChange={setClientActionActive} /><ClientDiagnostics agent={agent} /><ClientPermissions agent={agent} onActiveChange={setClientActionActive} onRestored={async () => { setPermissionMode('preserve'); await reload(); }} /></fieldset></div>}
  </Modal>;
}
