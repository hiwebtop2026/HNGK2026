import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  RELOAD_QUERY_PARAM,
  buildReloadUrl,
  chunkReloadRuntime,
  clearReloadQueryParam,
  hasAutoReloaded,
  installChunkReloadGuard,
  isChunkLoadError,
  reloadOnceForChunkLoadError,
  requireModuleExport,
} from './chunkReload';

const originalReplace = chunkReloadRuntime.replace;
let replaceMock: Mock<(url?: string) => void>;

beforeEach(() => {
  replaceMock = vi.fn<(url?: string) => void>();
  chunkReloadRuntime.replace = replaceMock;
  window.sessionStorage.clear();
});

afterEach(() => {
  chunkReloadRuntime.replace = originalReplace;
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

  it('识别 Firefox / Safari 文案与 webpack 风格 ChunkLoadError', () => {
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 12 failed.' })).toBe(true);
  });

  it('普通业务异常不当作 chunk 失败', () => {
    expect(isChunkLoadError(new Error('昵称或密码错误'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError({})).toBe(false);
  });
});

describe('reloadOnceForChunkLoadError（每会话最多一次，无 TTL）', () => {
  it('首次失败：先写标记再重载，且只调用一次 replace', () => {
    const result = reloadOnceForChunkLoadError();

    expect(result).toBe('reloaded');
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
    // 传入了带时间戳参数的重载 URL
    expect(replaceMock.mock.calls[0][0]).toContain(`${RELOAD_QUERY_PARAM}=`);
  });

  it('标记在重载前已写入：replace 被调用时标记已存在', () => {
    let markerAtReplace: string | null = null;
    replaceMock.mockImplementation(() => {
      markerAtReplace = window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    });

    reloadOnceForChunkLoadError();

    expect(markerAtReplace).toBe('1');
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
    expect(hasAutoReloaded()).toBe(true);
  });

  it('sessionStorage 不可用时不重载（写不了标记，重载会无限循环）', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });

    try {
      expect(reloadOnceForChunkLoadError()).toBe('unavailable');
      expect(replaceMock).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(window, 'sessionStorage', descriptor);
    }
  });
});

describe('buildReloadUrl / clearReloadQueryParam', () => {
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

  it('clearReloadQueryParam 清掉 __r 并保留 hash', () => {
    const replaceState = vi.fn();

    clearReloadQueryParam({
      href: 'https://hiwebtop2026.github.io/HNGK2026/?__r=1800000000000#/result',
      replaceState,
    });

    expect(replaceState).toHaveBeenCalledWith('/HNGK2026/#/result');
  });

  it('当前地址没有 __r 时不做任何事', () => {
    const replaceState = vi.fn();

    clearReloadQueryParam({ href: 'https://hiwebtop2026.github.io/HNGK2026/#/result', replaceState });

    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('requireModuleExport', () => {
  it('模块为 undefined（preload 被拦截）时抛可识别的 chunk 错误，而不是 TypeError: reading ResultPage', () => {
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

  it('正常模块原样返回导出', () => {
    const Component = () => null;
    expect(requireModuleExport<typeof Component>({ ResultPage: Component }, 'ResultPage')).toBe(Component);
  });
});

describe('installChunkReloadGuard', () => {
  it('首次 preloadError：preventDefault + 重载；已重载过则放行（不 preventDefault）', () => {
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
    const third = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(third);
    expect(third.defaultPrevented).toBe(false);
  });
});
