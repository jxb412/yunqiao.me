import React, { useState } from 'react';
import { UpdateInfo, call } from '../lib/api';
import { Btn } from './ui';

/** Downloads are always explicit; checking for a release never opens a browser. */
export default function UpdateActions({ update }: { update: UpdateInfo }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const portable = /-portable\.exe$/i.test(update.assetName ?? '');
  async function download(website = false) {
    setBusy(true); setError('');
    try {
      const result = website
        ? await call<UpdateInfo>('update.check', { source: 'website', minimumVersion: update.version })
        : update;
      if (!result.ok || !result.hasUpdate || !result.url) throw new Error(result.message || '官网暂未提供此版本的安装包，请稍后重试或使用 GitHub 下载。');
      if (website && portable && (!/-portable\.exe$/i.test(result.assetName ?? '')
        || (result.version === update.version && update.sha256 && result.sha256 !== update.sha256))) {
        throw new Error('官网便携版与 GitHub 发布信息不一致，请使用 GitHub 下载或稍后重试。');
      }
      const opened = await call('app.openExternal', { url: result.url });
      if (!opened.ok) throw new Error(opened.message || '无法打开下载链接，请稍后重试。');
    } catch (e: any) { setError(e.message || String(e)); }
    finally { setBusy(false); }
  }
  if (!update.hasUpdate || !update.url) return null;
  return <div>
    <div className="row" style={{ flexWrap: 'wrap' }}>
      {portable ? <span className="muted">Windows 便携版</span> : /-setup\.exe$/i.test(update.assetName ?? '') && <span className="muted">Windows 安装版</span>}
      <Btn size="sm" variant="primary" disabled={busy} onClick={() => download()}>{update.source === 'website' ? '官网下载' : 'GitHub 下载'}</Btn>
      {update.source === 'github' && <Btn size="sm" disabled={busy} onClick={() => download(true)}>{busy ? '处理中…' : '官网备用'}</Btn>}
    </div>
    {portable && <div className="muted">下载后先从托盘退出旧版，再运行新的便携版。</div>}
    {error && <div role="alert" className="muted" style={{ marginTop: 8, maxWidth: 460, whiteSpace: 'pre-wrap' }}>{error}</div>}
  </div>;
}
