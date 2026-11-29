export type RawDataKind = 'har' | 'netlog';

interface RawDataStoreOptions {
  maxItems: number;
  createId?: (kind: RawDataKind) => string;
}

export function createRawDataStore({ maxItems, createId = defaultCreateId }: RawDataStoreOptions) {
  const store = new Map<string, unknown>();
  const protectedIds = new Set<string>();

  function touch(id: string) {
    if (!store.has(id)) return;
    const value = store.get(id);
    store.delete(id);
    store.set(id, value);
  }

  function enforceLimit() {
    while (store.size > maxItems) {
      const oldestId = Array.from(store.keys()).find(id => !protectedIds.has(id));
      if (!oldestId) break;
      store.delete(oldestId);
    }
  }

  return {
    reserveId(kind: RawDataKind): string {
      return createId(kind);
    },

    /** The candidate stays in parser memory until this synchronous exchange.
     * Validate before deletion; a failed exchange must leave both residents intact.
     */
    replace(targetId: string, candidateId: string, rawData: unknown): void {
      if (!store.has(targetId) || !protectedIds.has(targetId)
        || candidateId === targetId || store.has(candidateId)) {
        throw new Error('替换目标已失效或候选 ID 不匹配');
      }
      store.delete(targetId);
      protectedIds.delete(targetId);
      store.set(candidateId, rawData);
      protectedIds.add(candidateId);
    },

    keep(kind: RawDataKind, rawData: unknown, owned = false): string {
      // Retain the existing budget, but never evict another live file owner.
      if (owned && store.size >= maxItems && Array.from(store.keys()).every(id => protectedIds.has(id))) {
        throw new Error('resource-stop：原始证据缓存预算已驻留其他文件，请先释放不再使用的文件');
      }
      const id = createId(kind);
      store.set(id, rawData);
      if (owned) protectedIds.add(id);
      enforceLimit();
      return id;
    },

    get(id: string): unknown {
      if (!store.has(id)) {
        throw new Error('Raw data not found or released');
      }
      touch(id);
      return store.get(id);
    },

    release(id: string): boolean {
      protectedIds.delete(id);
      return store.delete(id);
    },

    releaseAll(): boolean {
      const hadData = store.size > 0;
      store.clear();
      protectedIds.clear();
      return hadData;
    },

    size(): number {
      return store.size;
    },
  };
}

function defaultCreateId(kind: RawDataKind): string {
  return `${kind}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
