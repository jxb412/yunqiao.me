import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { readText } from '../agents/configFiles.js';
import type { AuroraStore } from '../store/index.js';
import { codexHome, marketName, marketRoot, type NativeInstall } from './market.js';

type Registration = 'registered' | 'missing' | 'conflict' | 'unknown';
type Table = Record<string, unknown>;
function table(value: unknown): Table | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Table : undefined;
}

/** One read per listing. A receipt can outlive both the client profile and its registration. */
export function readNativeRegistrations(store: AuroraStore) {
  const home = path.resolve(codexHome());
  let config: Table | undefined;
  try {
    const root = fs.lstatSync(home, { throwIfNoEntry: false });
    if (!root || (root.isDirectory() && !root.isSymbolicLink())) {
      config = parse(readText(path.join(home, 'config.toml')).replace(/^\uFEFF/, ''));
    }
  } catch { /* Never report a read or parse failure as an empty plugin table. */ }
  return (record: NativeInstall): { clientRegistration: Registration; enabled: boolean } => {
    if (record.clientHome && path.relative(home, record.clientHome)) return { clientRegistration: 'conflict', enabled: false };
    const markets = table(config?.marketplaces), plugins = table(config?.plugins);
    if (!config || (config.marketplaces !== undefined && !markets) || (config.plugins !== undefined && !plugins)) return { clientRegistration: 'unknown', enabled: false };
    const name = marketName(record.source, record.id);
    const market = markets?.[name], plugin = plugins?.[record.name + '@' + name];
    if (market !== undefined) {
      const source = table(market);
      if (source?.source_type !== 'local' || typeof source.source !== 'string' || !path.isAbsolute(source.source)
        || path.relative(marketRoot(store, record.source, record.id), source.source)) return { clientRegistration: 'conflict', enabled: false };
    }
    const entry = table(plugin);
    if (plugin !== undefined && (!entry || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean'))) return { clientRegistration: 'unknown', enabled: false };
    if (market === undefined || plugin === undefined) return { clientRegistration: 'missing', enabled: false };
    // The CLI defaults an existing [plugins."name@market"] entry to enabled.
    return { clientRegistration: 'registered', enabled: entry?.enabled !== false };
  };
}
