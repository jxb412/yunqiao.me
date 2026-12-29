import React, { useEffect, useRef, useState } from 'react';
import type { PageProps } from '../App';
import { call, type LocalAccount } from '../lib/api';
import { Btn, Ico, Modal } from './ui';
import ClientRestart from './ClientRestart';
import ClientPermissions from './ClientPermissions';
import type { OfficialSwitchResult } from '../../../src/core/agents/officialSwitch';
import type { LocalLoginInspection } from '../../../src/core/localClients';

type Kind = LocalAccount['kind'];
type Props = Pick<PageProps, 'state' | 'reload'>;
const clients = [
  { id: 'chatgpt-desktop', kind: 'chatgpt', name: 'ChatGPT / Codex 桌面版', hint: '打开桌面版，在登录页选择使用 ChatGPT 登录。' },
  { id: 'codex-cli', kind: 'chatgpt', name: 'Codex CLI', hint: '在新终端运行 codex login，按提示用浏览器授权。' },
  { id: 'claude-desktop', kind: 'claude', name: 'Claude 桌面版', hint: '打开 Claude 桌面版登录。桌面版与 Claude Code 分别授权。' },
  { id: 'claude-code', kind: 'claude', name: 'Claude Code', hint: '在新终端运行 claude auth login --claudeai，按提示授权。' },
  { id: 'gemini-cli', kind: 'gemini', name: 'Gemini CLI', hint: '打开 Gemini 后输入 /auth，选择使用 Google 账号登录。' },
  { id: 'copilot-cli', kind: 'copilot', name: 'GitHub Copilot CLI', hint: '在新终端运行 copilot login，按提示完成 GitHub 授权。' },
] as const;
const brands: Record<Kind, string> = { chatgpt: 'ChatGPT / Codex', claude: 'Claude', gemini: 'Gemini', copilot: 'GitHub Copilot' };
const kinds = Object.keys(brands) as Kind[];
export const officialKind = (id: string) => clients.find(c => c.id === id)?.kind;
export function presetAccount(id = ''): Kind {
  if (/anthropic|claude/i.test(id)) return 'claude';
  if (/gemini|google/i.test(id)) return 'gemini';
  if (/github|copilot/i.test(id)) return 'copilot';
  return 'chatgpt';
}
function preferredClient(state: Props['state'], kind: Kind) {
  const list = clients.filter(c => c.kind === kind);
  return (list.find(c => state.agents?.[c.id]?.connected && state.detected?.[c.id]?.installed)
    || list.find(c => state.agents?.[c.id]?.connected)
    || list.find(c => state.detected?.[c.id]?.installed) || list[0]).id;
}

export function OfficialAccountPanel({ state, reload, kind, agentId, showAll, onBusy }: Props & {
  kind: Kind; agentId?: string; showAll?: boolean; onBusy: (busy: boolean) => void;
}) {
  const [choice, setChoice] = useState(() => agentId || preferredClient(state, kind));
  const client = clients.find(c => c.id === choice)!;
  const [busy, setBusy] = useState(false);
  const select = (id: string) => { if (!busy) setChoice(id); };
  const options = clients.filter(c => c.kind === client.kind);
  return <div className="official-access">
    {showAll && <div className="official-brands" role="group" aria-label="官方账号类型">
      {kinds.map(k => <button type="button" key={k} disabled={busy} aria-pressed={k === client.kind}
        onClick={() => { if (k !== client.kind) select(preferredClient(state, k)); }}>{brands[k]}</button>)}
    </div>}
    {options.length > 1 ? <div className="segments official-targets" role="group" aria-label="选择授权客户端">
      {options.map(c => <button type="button" key={c.id} disabled={busy} aria-pressed={choice === c.id}
        className={choice === c.id ? 'selected' : ''} onClick={() => select(c.id)}>{c.name}</button>)}
    </div> : <b>{client.name}</b>}
    <LoginFlow key={choice} client={client} state={state} reload={reload} onBusy={b => { setBusy(b); onBusy(b); }} />
  </div>;
}

function LoginFlow({ client, state, reload, onBusy }: Props & {
  client: typeof clients[number]; onBusy: (busy: boolean) => void;
}) {
  const agentId = client.id;
  const [plan, setPlan] = useState<OfficialSwitchResult>();
  const [inspection, setInspection] = useState<LocalLoginInspection>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [retry, setRetry] = useState(0);
  const [backups, setBackups] = useState<string[]>([]);
  const [permissionDialog, setPermissionDialog] = useState(false);
  const sequence = useRef(0);
  const running = useRef(false);
  const inspect = () => call<LocalLoginInspection>('account.inspect', { agentId });
  const agent = state.agentCatalog?.find(a => a.id === agentId);
  const desktop = agentId.endsWith('-desktop');
  const existing = inspection?.status === 'present';
  const needsSwitch = plan?.ok && plan.needsSwitch;
  const binding = state.agents?.[agentId];
  const previousBackup = binding?.officialSwitchBackup;
  const provider = state.providers.find(p => p.id === binding?.providerId);

  useEffect(() => {
    const current = ++sequence.current;
    setPlan(undefined); setInspection(undefined); setError('');
    call<OfficialSwitchResult>('account.switch', { agentId }).then(result => {
      if (current === sequence.current) setPlan(result);
    }).catch(() => { if (current === sequence.current) setError('读取配置失败，请重新检查。'); });
    inspect().then(result => { if (current === sequence.current) setInspection(result); }).catch(() => {});
    return () => { ++sequence.current; };
  }, [agentId, retry]);

  // Check only this client's local status. Never import API providers from a polling loop.
  useEffect(() => {
    if (!waiting) return;
    let closed = false, checking = false;
    const check = async () => {
      if (closed || checking) return;
      checking = true;
      try {
        const status = await inspect();
        if (closed) return;
        setInspection(status);
        if (status.status === 'present' || status.status === 'unobservable') {
          setWaiting(false);
          setNotice(status.status === 'present' ? '已检测到本地登录凭据。请在客户端确认所用账号。' : status.message);
          void reload().catch(() => {});
        }
      } catch { /* A transient read failure does not end a browser authorization. */ }
      finally { checking = false; }
    };
    const timer = window.setInterval(check, 3000);
    const timeout = window.setTimeout(() => {
      closed = true; setWaiting(false); setNotice('已停止自动检测。如已完成登录，请点“重新检测”或在客户端确认。');
    }, 300000);
    window.addEventListener('focus', check);
    return () => { closed = true; clearInterval(timer); clearTimeout(timeout); window.removeEventListener('focus', check); };
  }, [waiting, agentId, reload]);

  async function run(launch: boolean) {
    if (!plan?.ok || running.current || waiting || permissionDialog) return;
    const current = ++sequence.current;
    running.current = true; setBusy(true); onBusy(true); setError(''); setNotice('');
    try {
      if (needsSwitch) {
        if (!plan.revision) throw new Error('请重新检测配置后再切换。');
        const applied = await call<OfficialSwitchResult>('account.switch', { agentId, revision: plan.revision });
        if (current !== sequence.current) return;
        setPlan(applied);
        if (applied.backup) setBackups(previous => [...new Set([...previous, applied.backup!])]);
        if (applied.ok || applied.configApplied) void reload().catch(() => {});
        if (!applied.ok || applied.needsSwitch) return;
      }
      if (!launch) return;
      const result = await call<{ ok: boolean; message: string }>('account.login', { agentId });
      if (current !== sequence.current) return;
      if (!result.ok) throw new Error(result.message || '未能启动官方客户端。');
      setNotice(result.message);
      if (!existing && inspection?.status !== 'unobservable' && agentId !== 'claude-desktop' && agentId !== 'copilot-cli') setWaiting(true);
    } catch (e: any) {
      if (current === sequence.current) setError(e.message || '操作未完成，请重新检测。');
    } finally { running.current = false; setBusy(false); onBusy(false); }
  }

  return <>
    <div className="official-summary">
      <div className="row wrap"><b>{needsSwitch ? '切回官方账号' : plan?.ok ? '使用官方账号' : plan ? '请先检查客户端配置' : '正在读取客户端配置…'}</b>
        {needsSwitch && binding?.connected && provider && <span className="chip">当前 · {provider.name}</span>}</div>
      {plan && <p role={plan.ok ? 'status' : 'alert'}>{plan.message}</p>}
      {!!needsSwitch && !!plan?.files?.length && <details><summary>查看将修改的文件</summary>{plan.files.map(file => <code key={file}>{file}</code>)}</details>}
      {!!backups.length && <details><summary>查看切换前的备份</summary>{backups.map(path => <code key={path}>{path}</code>)}</details>}
      {!backups.length && previousBackup && <details><summary>查看上次切回官方账号前的备份</summary><code>{previousBackup}</code></details>}
      {inspection && <p className="hint">{inspection.message}</p>}
    </div>
    {agent && (permissionDialog || needsSwitch && binding?.connected && binding.permissionMode === 'full-access' && !busy) &&
      <div className="notice warning"><div>
        <b>当前已开启高级执行权限</b>
        <p>切换账号会保留现有权限。如果想恢复原来的审批设置，请在切换前单独恢复。</p>
        <ClientPermissions agent={agent} onActiveChange={setPermissionDialog}
          onRestored={async () => { setPlan(undefined); try { await reload(); } finally { setRetry(n => n + 1); } }} />
      </div></div>}
    <div><b>{client.name}</b><p className="hint">{client.hint}</p>
      {desktop && <p className="hint">如果客户端已打开，请先保存工作，完全退出后再打开以加载新配置。</p>}
    </div>
    {notice && <div className="notice" role="status">{notice}{waiting && ' 正在等待本机登录记录…'}</div>}
    {error && <div className="notice warning" role="alert">{error}</div>}
    <div className="row wrap official-actions">
      {waiting ? <Btn onClick={() => { setWaiting(false); setNotice('已停止检测。客户端中的授权仍可继续。'); }}>停止检测</Btn> : <>
        {needsSwitch && <Btn variant={existing ? 'primary' : 'default'} disabled={busy || permissionDialog} onClick={() => run(false)}>仅切回官方账号</Btn>}
        {plan?.ok && <Btn variant={existing && needsSwitch ? 'default' : 'primary'} disabled={busy || permissionDialog} onClick={() => run(true)}>
          <Ico name="user" size={14} />{busy ? '处理中…' : needsSwitch ? (desktop ? '切回并打开客户端' : existing ? '切回并重新授权' : '切回并登录') : desktop ? '打开客户端登录' : existing ? '重新授权' : '登录授权'}
        </Btn>}
      </>}
      <Btn disabled={busy} onClick={() => { setWaiting(false); setNotice(''); setRetry(n => n + 1); }}>重新检测</Btn>
      {error && agent?.downloads?.current && <Btn variant="ghost" disabled={busy} onClick={() => call('app.openExternal', { url: agent.downloads?.current })}>安装客户端 ↗</Btn>}
    </div>
    {agent && plan?.ok && !needsSwitch && !busy && !waiting && (desktop || existing) && <ClientRestart agent={agent} />}
  </>;
}

export function OfficialAccountDialog({ state, reload, kind, agentId, onClose }: Props & {
  kind: Kind; agentId?: string; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return <Modal title={brands[kind] + ' 官方账号'} width={610} sub="使用自己的账号或订阅，无需填写 API 密钥。授权由官方客户端完成。"
    onClose={() => { if (!busy) onClose(); }} foot={<Btn disabled={busy} onClick={onClose}>关闭</Btn>}>
    <OfficialAccountPanel state={state} reload={reload} kind={kind} agentId={agentId} onBusy={setBusy} />
  </Modal>;
}
