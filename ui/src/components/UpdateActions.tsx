import React, { useState } from 'react';
import { UpdateInfo, call } from '../lib/api';
import { Btn } from './ui';

const isPortable = (info: UpdateInfo) => /-portable\.exe$/i.test(info.assetName ?? '');
const isInstaller = (info: UpdateInfo) => /-setup\.exe$/i.test(info.assetName ?? '');

/** Downloads are always explicit; checking for a release never opens a browser. */
export default function UpdateActions({ update }: { update: UpdateInfo }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const portable = isPortable(update);
  async function download(website = false) {
    setBusy(true); setError('');
    try {
      const result = website
        ? await call<UpdateInfo>('update.check', { source: 'website', minimumVersion: update.version })
        : update;
      if (!result.ok || !result.hasUpdate || !result.url) throw new Error(result.message || '官网暂未提供此版本的安装包，请稍后重试或使用 GitHub 下载。');
      if (website && portable) {
        // The available GitHub asset does not determine how this client was launched.
        // Only compare hashes of like-for-like portable builds.
        if (isInstaller(result) && !update.windowsChannel) {
          throw new Error('无法确认当前更新渠道。官网提供的是安装版，请重新检查更新或从 GitHub 下载便携版。');
        }
        const preferInstaller = update.windowsChannel === 'prefer-setup' && isInstaller(result);
        if (!preferInstaller && (!isPortable(result)
          || (result.version === update.version && update.sha256 && result.sha256 !== update.sha256))) {
          throw new Error('官网便携版与 GitHub 发布信息不一致，请使用 GitHub 下载或稍后重试。');
        }
      }
      const opened = await call('app.openExternal', { url: result.url });
      if (!opened.ok) throw new Error(opened.message || '无法打开下载链接，请稍后重试。');
    } catch (e: any) { setError(e.message || String(e)); }
    finally { setBusy(false); }
  }
  if (!update.hasUpdate || !update.url) return null;
  return <div>
    <div className="row" style={{ flexWrap: 'wrap' }}>
      {portable ? <span className="muted">Windows 便携版</span> : isInstaller(update) && <span className="muted">Windows 安装版</span>}
      <Btn size="sm" variant="primary" disabled={busy} onClick={() => download()}>{update.source === 'website' ? '官网下载' : 'GitHub 下载'}</Btn>
      {update.source === 'github' && <Btn size="sm" disabled={busy} onClick={() => download(true)}>{busy ? '处理中…' : '官网备用'}</Btn>}
    </div>
    {portable && <div className="muted">{update.windowsChannel === 'portable'
      ? '下载后先从托盘退出旧版，再运行新的便携版。'
      : update.windowsChannel === 'prefer-setup' && update.source === 'github'
        ? 'GitHub 当前仅提供便携版。要更新已安装的程序，请点击「官网备用」查找安装包。'
        : '便携版可独立运行，不会更新已安装的程序。'}</div>}
    {error && <div role="alert" className="muted" style={{ marginTop: 8, maxWidth: 460, whiteSpace: 'pre-wrap' }}>{error}</div>}
  </div>;
}
