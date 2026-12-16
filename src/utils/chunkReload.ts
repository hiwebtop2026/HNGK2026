/**
 * 发版窗口期的 chunk 加载失败兜底（R1.1）。
 *
 * 场景：部署新产物后仍停留在旧页面的用户点「一键生成」，旧 `ResultPage-*.js` 已 404 →
 * `TypeError: Failed to fetch dynamically imported module`。
 *
 * 规则（架构师定稿）：
 * - `sessionStorage` **布尔标记**，每会话最多自动重载一次；标记在 reload **之前**写入，
 *   加载成功后**不清除**，因此无论隔 15s / 25s / 60s 还是更久，都不允许第二次自动重载；
 * - 第二次失败只展示「页面已更新，请刷新」+ 刷新按钮，由用户手动刷新；
 * - `sessionStorage` 不可用（隐私模式）→ 不自动重载，直接给手动页；
 * - preloadError 监听与 ErrorBoundary 共用本模块的 `isChunkLoadError` / 重载逻辑，不另写一套。
 */

export const CHUNK_RELOAD_STORAGE_KEY = 'hngk_chunk_reload_done';
/** 重载时附加的时间戳参数名（绕开 index.html 缓存），加载成功后由 clearReloadQueryParam 清掉 */
export const RELOAD_QUERY_PARAM = '__r';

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
 * 真正的页面替换入口。抽成可替换对象，便于测试：
 * jsdom 里 `window.location.replace` 不可安全 stub，替换这里即可，生产行为不变。
 */
export const chunkReloadRuntime: { replace: (url?: string) => void } = {
  replace: (url?: string) => {
    if (url) {
      window.location.replace(url);
      return;
    }
    window.location.reload();
  },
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

/** 本会话是否已经自动重载过 */
export function hasAutoReloaded(): boolean {
  const storage = getSessionStorage();
  return storage?.getItem(CHUNK_RELOAD_STORAGE_KEY) === '1';
}

/** 带时间戳参数的重载 URL：`?__r=<ts>` 放在 hash 之前，路由不变 */
export function buildReloadUrl(href: string, stamp: number = Date.now()): string {
  try {
    const url = new URL(href);
    url.searchParams.set(RELOAD_QUERY_PARAM, String(stamp));
    return url.toString();
  } catch {
    const [base, hash] = href.split('#');
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}${RELOAD_QUERY_PARAM}=${stamp}${hash === undefined ? '' : `#${hash}`}`;
  }
}

/** 加载成功后清掉 `?__r=`，避免地址栏残留与分享带参数 */
export function clearReloadQueryParam(
  options: { href?: string; replaceState?: (url: string) => void } = {}
): void {
  try {
    const url = new URL(options.href ?? window.location.href);
    if (!url.searchParams.has(RELOAD_QUERY_PARAM)) return;
    url.searchParams.delete(RELOAD_QUERY_PARAM);
    const next = `${url.pathname}${url.search}${url.hash}`;
    const replaceState =
      options.replaceState ??
      ((target: string) => {
        if (typeof window.history?.replaceState === 'function') {
          window.history.replaceState(null, '', target);
        }
      });
    replaceState(next);
  } catch {
    // URL 解析失败时忽略，不影响主流程
  }
}

/**
 * 尝试自动重载一次（每会话最多一次）。
 * - `reloaded`：已写入标记并触发重载，调用方不要再做别的
 * - `blocked`：本会话已经重载过，不再重载（防循环）
 * - `unavailable`：sessionStorage 不可用，写不了标记 → 不重载（否则会无限循环）
 */
export function reloadOnceForChunkLoadError(
  options: { replace?: (url?: string) => void } = {}
): ChunkReloadResult {
  const replace = options.replace ?? chunkReloadRuntime.replace;
  const storage = getSessionStorage();
  if (!storage) return 'unavailable';
  if (storage.getItem(CHUNK_RELOAD_STORAGE_KEY) === '1') return 'blocked';
  try {
    // 先写标记再重载：即使重载过程中再次失败，也不会出现第二次自动重载
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');
  } catch {
    return 'unavailable';
  }
  replace(buildReloadUrl(window.location.href));
  return 'reloaded';
}

/**
 * 取具名导出，模块为空（如 preload 被拦截后 import 解析为 undefined）时
 * 转成**可识别的 chunk 错误**，避免抛出
 * `TypeError: Cannot read properties of undefined (reading 'ResultPage')` 把 chunk 识别绕掉。
 */
export function requireModuleExport<T>(
  mod: Record<string, unknown> | undefined,
  exportName: string
): T {
  const component = mod?.[exportName];
  if (!component) {
    throw new TypeError(`Failed to fetch dynamically imported module: ${exportName}`);
  }
  return component as T;
}

/**
 * 安装 Vite preload 失败监听（`main.tsx` 启动时调用）。
 * - 允许重载：`preventDefault()` + 写标记 + 重载；
 * - 不允许重载（已重载过 / 存储不可用）：**不** preventDefault，让 Vite 抛原始错误，
 *   由 ErrorBoundary 走「页面已更新，请刷新」手动页。
 */
export function installChunkReloadGuard(
  target: Window = window,
  replace?: (url?: string) => void
): () => void {
  const handler = (event: Event): void => {
    if (reloadOnceForChunkLoadError(replace ? { replace } : {}) === 'reloaded') {
      event.preventDefault();
    }
  };
  target.addEventListener('vite:preloadError', handler);
  return () => target.removeEventListener('vite:preloadError', handler);
}
