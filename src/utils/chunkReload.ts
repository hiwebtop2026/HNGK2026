/**
 * 发版窗口期的动态导入（chunk）加载失败兜底。
 *
 * 场景：部署新产物后仍停留在旧页面的用户点「一键生成」，
 * 旧 `ResultPage-*.js` 已被新版本替换 → 请求 404 →
 * `TypeError: Failed to fetch dynamically imported module`，整页落进错误边界。
 *
 * 处理：检测到这类错误时自动 reload 一次以获取新产物；
 * 用 sessionStorage 记录时间戳 + 10s TTL 防循环，第二次仍失败则交给
 * ErrorBoundary 显示「页面已更新，请刷新」。
 */

export const CHUNK_RELOAD_STORAGE_KEY = 'hngk_chunk_reload_at';
/** 两次自动重载的最小间隔：窗口内视为同一次故障，不再 reload */
export const CHUNK_RELOAD_TTL_MS = 10_000;

// 各浏览器对「动态 import 的 chunk 取不到」的文案不同，按关键字匹配
const CHUNK_ERROR_PATTERNS = [
  'failed to fetch dynamically imported module', // Chrome / Edge
  'error loading dynamically imported module', // Firefox
  'importing a module script failed', // Safari
  'chunkloaderror', // webpack 风格产物（兜底）
  'loading chunk',
  'loading css chunk',
] as const;

export type ChunkReloadResult = 'reloaded' | 'blocked' | 'unavailable';

/**
 * 真正执行重载的入口。抽成可替换对象，便于测试：
 * jsdom 里 `window.location.reload` 不可安全 stub，替换这里即可，生产默认行为不变。
 */
export const chunkReloadRuntime: { reload: () => void } = {
  reload: () => window.location.reload(),
};

/** 是否为「chunk / 动态导入加载失败」，而不是普通业务异常 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const candidate = error as { name?: unknown; message?: unknown };
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  const message =
    typeof candidate.message === 'string'
      ? candidate.message
      : typeof error === 'string'
        ? error
        : '';
  const text = `${name} ${message}`.toLowerCase();
  return CHUNK_ERROR_PATTERNS.some((pattern) => text.includes(pattern));
}

function getSessionStorage(): Storage | null {
  try {
    const storage = window.sessionStorage;
    // 隐私模式 / 被策略禁用时，读操作同样会抛 SecurityError
    storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    return storage;
  } catch {
    return null;
  }
}

/** 读取上一次自动重载的时间；已过期或非法值顺手清理并返回 null */
export function readChunkReloadAt(now: number = Date.now()): number | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
  if (raw === null) return null;
  const at = Number(raw);
  const stale = !Number.isFinite(at) || at <= 0 || now - at >= CHUNK_RELOAD_TTL_MS || now - at < 0;
  if (stale) {
    storage.removeItem(CHUNK_RELOAD_STORAGE_KEY);
    return null;
  }
  return at;
}

/** 手动清理标记（用户点击「刷新页面」时调用，避免把用户自己挡在外面） */
export function clearChunkReloadMarker(): void {
  getSessionStorage()?.removeItem(CHUNK_RELOAD_STORAGE_KEY);
}

/**
 * 尝试自动重载一次。
 * - `reloaded`：已写入标记并触发 reload，调用方不要再做别的
 * - `blocked`：TTL 内已经重载过，本次不再 reload（防循环）
 * - `unavailable`：sessionStorage 不可用，写不了标记 → 不 reload（否则可能无限循环）
 */
export function reloadOnceForChunkLoadError(
  options: { now?: number; reload?: () => void } = {}
): ChunkReloadResult {
  const now = options.now ?? Date.now();
  const reload = options.reload ?? chunkReloadRuntime.reload;
  const storage = getSessionStorage();
  if (!storage) return 'unavailable';
  if (readChunkReloadAt(now) !== null) return 'blocked';
  try {
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
  } catch {
    return 'unavailable';
  }
  reload();
  return 'reloaded';
}

/**
 * 安装 Vite preload 失败监听（`main.tsx` 启动时调用）。
 * 返回卸载函数，便于测试复用。
 */
export function installChunkReloadGuard(
  target: Window = window,
  reload?: () => void
): () => void {
  const handler = (event: Event): void => {
    if (reloadOnceForChunkLoadError(reload ? { reload } : {}) === 'reloaded') {
      // 已接管：阻止 Vite 默认抛错，避免整页直接进错误边界
      event.preventDefault();
    }
  };
  target.addEventListener('vite:preloadError', handler);
  return () => target.removeEventListener('vite:preloadError', handler);
}
