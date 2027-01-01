import { useEffect, useState } from 'react';
import { call, type Provider, type ProviderModel } from '../lib/api';

interface Discovery {
  scope: string;
  pending?: boolean;
  failed?: boolean;
  candidates: ProviderModel[];
  token?: string;
}

// The provider's stored catalog is always authoritative. Only the new IDs from
// the current read-only request can supplement it until the user saves a model.
export function useModelDiscovery(provider: Provider | undefined, proxy: string | undefined, initial: boolean) {
  const id = provider?.enabled && provider.id !== 'official' ? provider.id : '';
  const scope = JSON.stringify([id, provider?.format, provider?.baseUrl, provider?.headers, provider?.proxy,
    provider?.apiKeys?.map(k => [k.id, k.enabled, k.key, k.hasKey]), proxy]);
  const [request, setRequest] = useState(() => ({ id: initial ? id : '', created: false }));
  const [data, setData] = useState<Discovery>();
  useEffect(() => {
    if (!id || request.id !== id) { setData(undefined); return; }
    let active = true;
    setData(previous => previous?.scope === scope
      ? { ...previous, pending: true, failed: false }
      : { scope, pending: true, candidates: [] });
    // The initial mount may be replayed by React. Do not issue two requests.
    void Promise.resolve().then(async () => {
      if (!active) return;
      try {
        const response = await call('provider.models', { providerId: id, previewOnly: true });
        if (!active) return;
        if (!response.ok) throw new Error();
        const ids = new Set<string>(response.candidateIds);
        const candidates = response.discoveryToken ? response.models.filter((m: ProviderModel) => ids.has(m.id)) : [];
        setData({ scope, candidates, token: response.discoveryToken });
      } catch {
        if (active) setData(previous => previous && { ...previous, pending: false, failed: true });
      }
    });
    return () => { active = false; };
  }, [id, scope, request]);

  const current = data?.scope === scope && request.id === id ? data : undefined;
  const stored = provider?.models || [];
  const known = new Set(stored.map(m => m.id));
  const candidates = current?.candidates.filter(m => !known.has(m.id)) || [];
  return {
    models: candidates.length ? [...stored, ...candidates] : stored,
    token: current?.token,
    loading: current?.pending,
    warning: current?.failed
      ? (request.created ? '供应商已保存，模型列表暂未同步。' : '模型列表暂不可用。') + '可继续选用已有模型或手动输入模型 ID。' : '',
    fetch: (providerId: string, created = false) => setRequest({ id: providerId, created }),
    clear: () => setRequest({ id: '', created: false }),
  };
}
