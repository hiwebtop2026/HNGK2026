import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import {
  CHUNK_RELOAD_MIN_VISIBLE_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  RELOAD_QUERY_PARAM,
  bootstrapChunkRecovery,
  buildReloadUrl,
  chunkReloadRuntime,
  clearReloadQueryParam,
  hasAutoReloaded,
  installChunkReloadGuard,
  isChunkLoadError,
  markAutoReloaded,
  reloadOnceForChunkLoadError,
  reloadWithCacheBust,
  requireModuleExport,
  syncReloadMarkerFromUrl,
} from './chunkReload';

const originalReplace = chunkReloadRuntime.replace;
let replaceMock: Mock<(url?: string) => void>;

/** 模块加载时先保存原生描述符，测试里替换后按它恢复 */
const originalSessionStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');

function restoreSessionStorage(): void {
  if (originalSessionStorageDescriptor) {
    Object.defineProperty(window, 'sessionStorage', originalSessionStorageDescriptor);
  }
}

function stubSessionStorage(overrides: Partial<Storage>): void {
  Object.defineProperty(window, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
      ...overrides,
    } as unknown as Storage,
  });
}

function stubThrowingSessionStorage(): void {
  Object.defineProperty(window, 'sessionStorage', {
    configurable: true,
    get() {
      throw new Error('SecurityError');
    },
  });
}

beforeEach(() => {
  replaceMock = vi.fn<(url?: string) => void>();
  chunkReloadRuntime.replace = replaceMock;
  window.sessionStorage.clear();
});

afterEach(() => {
  chunkReloadRuntime.replace = originalReplace;
  // 先恢复原生 sessionStorage，再清理（顺序反了会在被替换的 getter 上抛 SecurityError）
  restoreSessionStorage();
  window.sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('isChunkLoadError', () => {
  it('识别 Chrome / Edge 的 "Failed to fetch dynamically imported module"', () => {
    expect(
      isChunkLoadError(
        new TypeError('Failed to fetch dynamically imported module: https://x/assets/ResultPage-abc.js')
      )
    ).toBe(true);
  });

  it('识别 Firefox / Safari / Vite CSS 预加载失败 / webpack 文案', () => {
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/ResultPage-abc.css'))).toBe(true);
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 12 failed.' })).toBe(true);
  });

  it('普通业务异常不当作 chunk 失败', () => {
    expect(isChunkLoadError(new Error('昵称或密码错误'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError({})).toBe(false);
  });
});

describe('markAutoReloaded / reloadOnceForChunkLoadError', () => {
  it('首次：标记 marked 并写入 sessionStorage', () => {
    expect(markAutoReloaded()).toBe('marked');
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
    expect(hasAutoReloaded()).toBe(true);
  });

  it('已标记：再次调用返回 blocked', () => {
    markAutoReloaded();
    expect(markAutoReloaded()).toBe('blocked');
  });

  it('sessionStorage 读写被禁用：unavailable 且不重载', () => {
    stubThrowingSessionStorage();

    expect(markAutoReloaded()).toBe('unavailable');
    expect(reloadOnceForChunkLoadError()).toBe('unavailable');
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('setItem 抛错（配额/策略）：unavailable 且不重载', () => {
    stubSessionStorage({
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });

    expect(markAutoReloaded()).toBe('unavailable');
    expect(reloadOnceForChunkLoadError()).toBe('unavailable');
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('首次重载：先写标记再 replace，且 URL 带 __r 时间戳', () => {
    const result = reloadOnceForChunkLoadError();

    expect(result).toBe('reloaded');
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
    expect(replaceMock.mock.calls[0][0]).toContain(`${RELOAD_QUERY_PARAM}=`);
  });

  it('15s / 25s / 60s / 5 分钟后重试都不再重载', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-16T12:00:00Z').getTime();
    vi.setSystemTime(t0);

    expect(reloadOnceForChunkLoadError()).toBe('reloaded');
    for (const elapsed of [15_000, 25_000, 60_000, 300_000]) {
      vi.setSystemTime(t0 + elapsed);
      expect(reloadOnceForChunkLoadError()).toBe('blocked');
    }
    expect(replaceMock).toHaveBeenCalledTimes(1);
  });
});

describe('buildReloadUrl / reloadWithCacheBust', () => {
  it('在 hash 之前追加 __r 时间戳，路由不变', () => {
    const url = buildReloadUrl('https://hiwebtop2026.github.io/HNGK2026/#/result', 1_800_000_000_000);

    expect(url).toContain('__r=1800000000000');
    expect(url).toContain('#/result');
    expect(url.indexOf('__r=')).toBeLessThan(url.indexOf('#'));
  });

  it('已带查询参数时用 & 追加', () => {
    const url = buildReloadUrl('https://x.test/app/?a=1#/result', 42);

    expect(url).toContain('a=1');
    expect(url).toContain('__r=42');
  });

  it('reloadWithCacheBust 用带 __r 的 URL 替换页面（手动刷新复用）', () => {
    reloadWithCacheBust('https://hiwebtop2026.github.io/HNGK2026/#/result', replaceMock);

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock.mock.calls[0][0]).toContain(`${RELOAD_QUERY_PARAM}=`);
    expect(replaceMock.mock.calls[0][0]).toContain('#/result');
  });
});

describe('syncReloadMarkerFromUrl', () => {
  it('URL 带 __r 时把标记补回 sessionStorage（webview 清 storage 兜底）', () => {
    expect(syncReloadMarkerFromUrl('https://x.test/app/?__r=123#/result')).toBe(true);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
  });

  it('URL 不带 __r 时不写标记', () => {
    expect(syncReloadMarkerFromUrl('https://x.test/app/#/result')).toBe(false);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
  });

  it('storage 不可用时返回 false 且不抛错', () => {
    stubThrowingSessionStorage();
    expect(syncReloadMarkerFromUrl('https://x.test/app/?__r=123#/result')).toBe(false);
  });
});

describe('clearReloadQueryParam', () => {
  it('清掉 __r 并保留 hash', () => {
    const replaceState = vi.fn();

    clearReloadQueryParam({
      href: 'https://hiwebtop2026.github.io/HNGK2026/?__r=1800000000000#/result',
      replaceState,
    });

    expect(replaceState).toHaveBeenCalledWith('/HNGK2026/#/result');
  });

  it('保留 window.history.state（react-router 的 usr）', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    window.history.replaceState({ usr: { path: '/result' } }, '', '/HNGK2026/#/result');
    replaceState.mockClear();

    clearReloadQueryParam({ href: 'https://hiwebtop2026.github.io/HNGK2026/?__r=1#/result' });

    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState.mock.calls[0][0]).toEqual({ usr: { path: '/result' } });
    expect(replaceState.mock.calls[0][2]).toBe('/HNGK2026/#/result');
  });

  it('当前地址没有 __r 时不做任何事', () => {
    const replaceState = vi.fn();

    clearReloadQueryParam({ href: 'https://x.test/app/#/result', replaceState });

    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('requireModuleExport', () => {
  it('模块为 undefined（preload 被拦截）时抛可识别的 chunk 错误', () => {
    let thrown: unknown;
    try {
      requireModuleExport(undefined, 'ResultPage');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe('Failed to fetch dynamically imported module: ResultPage');
    expect((thrown as Error).message).not.toContain('Cannot read properties of undefined');
    expect(isChunkLoadError(thrown)).toBe(true);
  });

  it('模块存在但缺少具名导出：同样抛可识别的 chunk 错误', () => {
    let thrown: unknown;
    try {
      requireModuleExport({ ResultPage: () => null }, 'MajorScorePage');
    } catch (error) {
      thrown = error;
    }

    expect((thrown as Error).message).toBe('Failed to fetch dynamically imported module: MajorScorePage');
    expect(isChunkLoadError(thrown)).toBe(true);
  });

  it('正常模块原样返回导出', () => {
    const Component = () => null;
    expect(requireModuleExport<typeof Component>({ ResultPage: Component }, 'ResultPage')).toBe(Component);
  });
});

describe('installChunkReloadGuard', () => {
  it('允许重载时 preventDefault + 重载；已重载过则放行', () => {
    const target = new EventTarget();
    const off = installChunkReloadGuard(target as unknown as Window, replaceMock);

    const first = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(replaceMock).toHaveBeenCalledTimes(1);

    const second = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    expect(replaceMock).toHaveBeenCalledTimes(1);

    off();
  });

  it('storage 不可用（unavailable）时不 preventDefault，也不重载', () => {
    stubThrowingSessionStorage();
    const target = new EventTarget();
    installChunkReloadGuard(target as unknown as Window, replaceMock);

    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(replaceMock).not.toHaveBeenCalled();
  });
});

describe('bootstrapChunkRecovery（main.tsx 启动序列）', () => {
  it('先补标记再清参数：带 __r 的地址刷新后仍算「已重载」', () => {
    const target = new EventTarget();
    const replaceState = vi.fn();
    const href = 'https://hiwebtop2026.github.io/HNGK2026/?__r=1800000000000#/result';

    const off = bootstrapChunkRecovery({
      target: target as unknown as Window,
      href,
      replace: replaceMock,
      replaceState,
    });

    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
    expect(replaceState).toHaveBeenCalledWith('/HNGK2026/#/result');

    // 标记已补：再触发 preloadError 不再 preventDefault、不再重载
    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(replaceMock).not.toHaveBeenCalled();

    off();
  });

  it('地址不带 __r：不补标记，首次 preloadError 照常重载', () => {
    const target = new EventTarget();
    const replaceState = vi.fn();

    bootstrapChunkRecovery({
      target: target as unknown as Window,
      href: 'https://hiwebtop2026.github.io/HNGK2026/#/result',
      replace: replaceMock,
      replaceState,
    });

    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();

    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(replaceMock).toHaveBeenCalledTimes(1);
  });

  it('loading 提示最小展示时长常量不小于 300ms', () => {
    expect(CHUNK_RELOAD_MIN_VISIBLE_MS).toBeGreaterThanOrEqual(300);
  });
});
