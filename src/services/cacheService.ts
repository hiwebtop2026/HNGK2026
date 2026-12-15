interface CacheEntry {
  data: unknown;
  timestamp: number;
}

const CACHE_DURATION = 30 * 60 * 1000;

const cache = new Map<string, CacheEntry>();

// 同一 key 的并发请求共享同一个 Promise：
// 生成方案时多个专业组会并行请求同一所学校的专业分数，
// 没有这一步会各自发起一次数据库查询（N+1）。
const pendingRequests = new Map<string, Promise<unknown>>();

function getCacheKey(prefix: string, ...args: unknown[]): string {
  return `${prefix}:${JSON.stringify(args)}`;
}

function isExpired(entry: CacheEntry): boolean {
  return Date.now() - entry.timestamp > CACHE_DURATION;
}

function getFromCache<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) {
    try {
      const stored = localStorage.getItem(key);
      if (stored) {
        const parsed = JSON.parse(stored) as CacheEntry;
        // 持久化缓存同样要校验 TTL，否则刷新页面后会一直命中过期数据
        if (isExpired(parsed)) {
          localStorage.removeItem(key);
          return null;
        }
        cache.set(key, parsed);
        return parsed.data as T;
      }
    } catch {
      return null;
    }
    return null;
  }
  
  if (isExpired(entry)) {
    cache.delete(key);
    localStorage.removeItem(key);
    return null;
  }
  
  return entry.data as T;
}

// 空数组视为“本次没有拿到数据”（如网络抖动、云端尚未导入），不写入缓存：
// 否则一次失败会在 TTL 内持续返回空结果，页面看起来像“数据丢了”。
function isEmptyResult(data: unknown): boolean {
  return Array.isArray(data) && data.length === 0;
}

function setCache(key: string, data: unknown): void {
  const entry: CacheEntry = {
    data,
    timestamp: Date.now(),
  };
  cache.set(key, entry);
  try {
    localStorage.setItem(key, JSON.stringify(entry));
  } catch {
    console.warn('localStorage quota exceeded, cache not saved');
  }
}

function clearCache(): void {
  cache.clear();
  pendingRequests.clear();
  try {
    Object.keys(localStorage).forEach(key => {
      if (key.startsWith('gaokao_cache:')) {
        localStorage.removeItem(key);
      }
    });
  } catch {
    console.warn('Failed to clear localStorage cache');
  }
}

function clearAllLocalStorage(): void {
  cache.clear();
  try {
    Object.keys(localStorage).forEach(key => {
      localStorage.removeItem(key);
    });
  } catch {
    console.warn('Failed to clear all localStorage');
  }
}

function clearCacheByPrefix(prefix: string): void {
  const keysToRemove: string[] = [];
  cache.forEach((_, key) => {
    if (key.startsWith(`gaokao_cache:${prefix}:`)) {
      keysToRemove.push(key);
    }
  });
  keysToRemove.forEach(key => cache.delete(key));
  
  try {
    Object.keys(localStorage).forEach(key => {
      if (key.startsWith(`gaokao_cache:${prefix}:`)) {
        localStorage.removeItem(key);
      }
    });
  } catch {
    console.warn('Failed to clear localStorage cache');
  }
}

export const cacheService = {
  async get<T>(prefix: string, fetcher: () => Promise<T>, ...args: unknown[]): Promise<T> {
    const key = `gaokao_cache:${getCacheKey(prefix, ...args)}`;
    const cached = getFromCache<T>(key);
    
    if (cached !== null) {
      return cached;
    }

    const inFlight = pendingRequests.get(key);
    if (inFlight) {
      return inFlight as Promise<T>;
    }

    const request = (async () => {
      try {
        const data = await fetcher();
        if (!isEmptyResult(data)) {
          setCache(key, data);
        }
        return data;
      } finally {
        pendingRequests.delete(key);
      }
    })();

    pendingRequests.set(key, request);
    return request;
  },
  
  invalidate(prefix: string, ...args: unknown[]): void {
    const key = `gaokao_cache:${getCacheKey(prefix, ...args)}`;
    cache.delete(key);
    localStorage.removeItem(key);
  },
  
  clear: clearCache,
  
  clearAll: clearAllLocalStorage,
  
  clearByPrefix: clearCacheByPrefix,
  
  getStats(): { size: number; memorySize: number } {
    return {
      size: cache.size,
      memorySize: JSON.stringify(Array.from(cache.entries())).length,
    };
  },
};