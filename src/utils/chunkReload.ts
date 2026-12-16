/**
 * 发版窗口期的 chunk 加载失败兜底（R1.3）。
 *
 * 场景：部署新产物后仍停留在旧页面的用户点「一键生成」，旧 `ResultPage-*.js` 已 404 →
 * `TypeError: Failed to fetch dynamically imported module`。
 *
 * 规则：
 * - **只有 ErrorBoundary 一条重载路径**：先渲染「正在加载新版本…」≥300ms 再 `location.replace`，
 *   避免 reload 过快导致提示来不及绘制；不再有 preloadError 的「立即重载」旁路；
 * - `sessionStorage` **布尔标记**，每会话最多自动重载一次；标记在 reload **之前**写入，
 *   成功后不清除；
 * - `sessionStorage` 不可用 / 被 webview 清空时，用 URL 上的 `?__r=<ts>` 兜底把标记补回去；
 * - 手动「刷新页面」也走 `buildReloadUrl`（带时间戳），绕开 gh-pages `index.html` 的 max-age 缓存；
 * - 清 `?__r=` 必须**在路由初始化之后**做，且保留 `window.history.state`（含 `usr`，即使为 null）。
 *
 * ⚠️ 覆盖范围：只兜住**路由级**动态 import（`App.tsx` 里 lazy 的 4 个页面）。
 * 非路由的按需动态 import —— `xlsx` / `exceljs`（`volunteerUtils.ts` 导入导出）、
 * `scoreDistributionService`（`dataUtils.ts` 排名查询）—— 发生在事件回调里，抛错不会进入
 * ErrorBoundary，**没有全局兜底**；失败时表现为该次操作报错，不会自动重载。
 * 若以后要给它们兜底，需要各自 try/catch 后调用本文件的 `isChunkLoadError` 判定。
 */

export const CHUNK_RELOAD_STORAGE_KEY = 'hngk_chunk_reload_done';
/** 重载时附加的时间戳参数名（绕开 index.html 缓存），加载成功后清掉 */
export const RELOAD_QUERY_PARAM = '__r';
/** 「正在加载新版本…」的最小展示时长，避免 reload 过快导致提示来不及绘制 */
export const CHUNK_RELOAD_MIN_VISIBLE_MS = 300;

// 各浏览器对「动态 import / 预加载资源取不到」的文案不同，按关键字匹配
const CHUNK_ERROR_PATTERNS = [
  'failed to fetch dynamically imported module', // Chrome / Edge
  'error loading dynamically imported module', // Firefox
  'importing a module script failed', // Safari
  'unable to preload css', // Vite CSS 预加载失败
  'chunkloaderror', // webpack 风格产物（兜底）
  'loading chunk',
  'loading css chunk',
] as const;

export type ChunkReloadMarkResult = 'marked' | 'blocked' | 'unavailable';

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

/** 是否为「chunk / 动态导入 / 资源预加载失败」，而不是普通业务异常 */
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

/**
 * 写入「本会话已重载」标记。
 * - `marked`：本次新写入
 * - `blocked`：已重载过，不再重载
 * - `unavailable`：sessionStorage 不可用（读或写失败）
 */
export function markAutoReloaded(): ChunkReloadMarkResult {
  const storage = getSessionStorage();
  if (!storage) return 'unavailable';
  if (storage.getItem(CHUNK_RELOAD_STORAGE_KEY) === '1') return 'blocked';
  try {
    // 先写标记再重载：即使重载过程中再次失败，也不会出现第二次自动重载
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');
  } catch {
    return 'unavailable';
  }
  return 'marked';
}

/** 带时间戳参数的重载 URL：`?__r=<ts>` 放在 hash 之前，路由不变 */
export function buildReloadUrl(href: string, stamp: number = Date.now()): string {
  try {
    const url = new URL(href);
    // set 而非 append：地址上永远只有一个 __r
    url.searchParams.set(RELOAD_QUERY_PARAM, String(stamp));
    return url.toString();
  } catch {
    const [base, hash] = href.split('#');
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}${RELOAD_QUERY_PARAM}=${stamp}${hash === undefined ? '' : `#${hash}`}`;
  }
}

/** 用带时间戳的 URL 替换当前页（自动重载与手动刷新共用） */
export function reloadWithCacheBust(
  href: string = window.location.href,
  replace: (url?: string) => void = chunkReloadRuntime.replace
): void {
  replace(buildReloadUrl(href));
}

/**
 * `?__r` 兜底：webview 可能在刷新时清掉 sessionStorage，
 * 只要 URL 上还带着 `__r`，就把「已重载」标记补回去，避免二次自动重载。
 *
 * 必须在清参数**之前**调用（`main.tsx` 启动时），否则 URL 上已经没有 `__r` 了。
 */
export function syncReloadMarkerFromUrl(href: string = window.location.href): boolean {
  try {
    const url = new URL(href);
    if (!url.searchParams.has(RELOAD_QUERY_PARAM)) return false;
    const storage = getSessionStorage();
    if (!storage) return false;
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

/**
 * 清掉 `?__r=`，**保留** `window.history.state`（react-router 把 `usr` 存在这里，
 * 清空或替换成 `{}` 都会让登录态的 `usr` 键丢失）。
 *
 * ⚠️ 调用时机：必须在路由初始化（HashRouter 写入 `{usr, key, idx}`）**之后**，
 * 否则读到的是 `null`，替换后 state 里就没有 `usr` 了。
 */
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
          // 原样传回当前 state（含 usr: null），不要构造新对象
          window.history.replaceState(window.history.state, '', target);
        }
      });
    replaceState(next);
  } catch {
    // URL 解析失败时忽略，不影响主流程
  }
}

/**
 * 取具名导出，模块为空或缺少该导出（如 preload 被拦截后 import 解析为 undefined）时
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
