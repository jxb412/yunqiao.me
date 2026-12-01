import { isDeepStrictEqual } from 'node:util';
import { isIPv4 } from 'node:net';
import type { Provider } from './store/types.js';
import { providerOrigin } from './providerBalanceValidation.js';

/** Outbound provider key slots only. The gateway's inbound access checks are separate. */
export function configuredProviderKeys(provider: Pick<Provider, 'baseUrl' | 'apiKeys'>) {
  let url: URL;
  try { url = new URL(provider.baseUrl); } catch { return []; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return [];
  const host = url.hostname;
  let anonymous = host === 'localhost' || host === '[::1]';
  if (isIPv4(host)) {
    const [first, second] = host.split('.').map(Number);
    anonymous = first === 127 || first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
  }
  return provider.apiKeys.filter(key => key.enabled && (!!key.key.trim() || anonymous));
}

export function preferredProviderKey(provider: Pick<Provider, 'baseUrl' | 'apiKeys'>) {
  const configured = configuredProviderKeys(provider);
  return configured.find(slot => slot.key.trim()) ?? configured[0];
}

function freshHeaders(next?: Record<string, string>, previous?: Record<string, string>): Record<string, string> | undefined {
  const existing = new Set(Object.values(previous ?? {}));
  const fresh = Object.entries(next ?? {}).filter(([, value]) => !existing.has(value));
  return fresh.length ? Object.fromEntries(fresh) : undefined;
}

/** Full editor drafts and partial updates both pass through this check before any network use. */
export function isolateProviderCredentials(previous: Provider, next: Provider): Provider {
  const apiChanged = providerOrigin(previous.baseUrl) !== providerOrigin(next.baseUrl);
  const oldQuery = previous.balanceQuery;
  const query = next.balanceQuery;
  const queryChanged = providerOrigin(oldQuery?.url ?? previous.baseUrl) !== providerOrigin(query?.url ?? next.baseUrl);
  if (apiChanged) {
    const previousKeys = new Set(previous.apiKeys.map(key => key.key.trim()));
    next = { ...next, headers: freshHeaders(next.headers, previous.headers),
      apiKeys: next.apiKeys.map(key => previousKeys.has(key.key.trim()) ? { ...key, key: '' } : key) };
  }
  if (apiChanged && isDeepStrictEqual(oldQuery, query)) return { ...next, balanceQuery: undefined };
  if ((apiChanged || queryChanged) && query && oldQuery) {
    return { ...next, balanceQuery: { ...query,
      token: query.token === oldQuery.token ? undefined : query.token,
      headers: freshHeaders(query.headers, oldQuery.headers),
      body: query.body === oldQuery.body ? undefined : query.body,
    } };
  }
  return next;
}
