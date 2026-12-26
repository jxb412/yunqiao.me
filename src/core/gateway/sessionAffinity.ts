import { createHash } from 'node:crypto';
import type { AuroraStore, RoutingGroup } from '../store/index.js';
import type { Candidate } from './router.js';

const duration = 30 * 24 * 60 * 60 * 1000;
const capacity = 2000;
const file = 'group-affinity.json';
interface Binding { member: string; at: number }
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const memberId = (candidate: Candidate) => digest(candidate.provider.id, candidate.model);
const current = (entry: Binding, now: number) => Number.isSafeInteger(entry?.at) && entry.at <= now && now - entry.at < duration;
const validId = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

/** Only hashes and timestamps go into the disposable route cache. */
export class SessionAffinity {
  private memory = new Map<string, Binding>();
  private disk?: Map<string, Binding>;
  warning?: string;
  constructor(private readonly store: AuroraStore) {}

  private persisted(now: number) {
    if (!this.disk) {
      const map = this.disk = new Map<string, Binding>();
      const saved = this.store.readExtra<unknown>(file, []);
      if (Array.isArray(saved)) for (const item of saved.slice(-capacity)) {
        if (validId(item?.id) && validId(item?.member) && current(item, now)) {
          map.set(item.id, { member: item.member, at: item.at });
        }
      }
    }
    return this.disk;
  }

  reset() {
    this.memory = new Map();
    this.disk = undefined;
    this.warning = undefined;
  }

  forSession(group: RoutingGroup, session?: string) {
    const mode = group.sessionAffinity;
    if (!session || (mode !== 'memory' && mode !== '30d')) return;
    const id = digest(group.id, group.affinityGeneration, session);
    const now = Date.now();
    const map = mode === 'memory' ? this.memory : this.persisted(now);
    const entry = map.get(id);
    const preferred = entry && (mode === 'memory' || current(entry, now)) ? entry.member : undefined;
    return {
      matches: (candidate: Candidate) => !!preferred && memberId(candidate) === preferred,
      remember: (candidate: Candidate) => {
        // A settings change or a stopped gateway must not be undone by a late response.
        if (map !== (mode === 'memory' ? this.memory : this.disk)) return;
        const active = this.store.listGroups().find(g => g.id === group.id);
        if (!active?.enabled || active.sessionAffinity !== mode || active.affinityGeneration !== group.affinityGeneration) return;
        const at = Date.now();
        map.delete(id);
        map.set(id, { member: memberId(candidate), at });
        if (map.size > capacity) map.delete(map.keys().next().value!);
        if (mode !== '30d') return;
        for (const [key, value] of map) if (!current(value, at)) map.delete(key);
        try {
          this.store.writeExtra(file, Array.from(map, ([id, value]) => ({ id, ...value })));
          this.warning = undefined;
        } catch {
          this.warning = '会话固定记录暂时无法保存，本次运行仍可使用。请检查数据目录的空间和权限。';
        }
      },
    };
  }
}
