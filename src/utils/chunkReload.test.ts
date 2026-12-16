import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import {
  CHUNK_RELOAD_MIN_VISIBLE_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  RELOAD_QUERY_PARAM,
  buildReloadUrl,
  chunkReloadRuntime,
  clearReloadQueryParam,
  hasAutoReloaded,
  isChunkLoadError,
  markAutoReloaded,
  reloadWithCacheBust,
  requireModuleExport,
  syncReloadMarkerFromUrl,
} from './chunkReload';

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

const originalReplace = chunkReloadRuntime.replace;
let replaceMock: Mock<(url?: string) => void>;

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

describe('markAutoReloaded（每会话一次）', () => {
  it('首次：marked 并写入 sessionStorage', () => {
    expect(markAutoReloaded()).toBe('marked');
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
    expect(hasAutoReloaded()).toBe(true);
  });

  it('已标记：再次调用返回 blocked（与时间间隔无关）', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-16T12:00:00Z').getTime();
    vi.setSystemTime(t0);

    expect(markAutoReloaded()).toBe('marked');
    for (const elapsed of [15_000, 25_000, 60_000, 300_000]) {
      vi.setSystemTime(t0 + elapsed);
      expect(markAutoReloaded()).toBe('blocked');
    }
  });

  it('sessionStorage 读被禁用：unavailable', () => {
    stubThrowingSessionStorage();
    expect(markAutoReloaded()).toBe('unavailable');
  });

  it('setItem 抛错（配额/策略）：unavailable 且不重载', () => {
    stubSessionStorage({
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });

    expect(markAutoReloaded()).toBe('unavailable');
    expect(replaceMock).not.toHaveBeenCalled();
  });
});

describe('buildReloadUrl / reloadWithCacheBust', () => {
  it('在 hash 之前追加 __r 时间戳，路由不变', () => {
    const url = buildReloadUrl('https://hiwebtop2026.github.io/HNGK2026/#/result', 1_800_000_000_000);

    expect(url).toContain('__r=1800000000000');
    expect(url).toContain('#/result');
    expect(url.indexOf('__r=')).toBeLessThan(url.indexOf('#'));
  });

  it('地址上已带 __r 时只保留一个（set 覆盖，不叠加）', () => {
    const url = buildReloadUrl('https://x.test/app/?__r=111#/result', 222);

    expect(url.match(/__r=/g)).toHaveLength(1);
    expect(url).toContain('__r=222');
    expect(url).not.toContain('__r=111');
  });

  it('reloadWithCacheBust 用带 __r 的 URL 替换页面（手动刷新复用）', () => {
    reloadWithCacheBust('https://hiwebtop2026.github.io/HNGK2026/#/result', replaceMock);

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock.mock.calls[0][0]).toContain(`${RELOAD_QUERY_PARAM}=`);
    expect(replaceMock.mock.calls[0][0]).toContain('#/result');
  });
});

describe('syncReloadMarkerFromUrl（webview 清 storage 兜底）', () => {
  it('URL 带 __r 时把标记补回 sessionStorage', () => {
    expect(syncReloadMarkerFromUrl('https://x.test/app/?__r=123#/result')).toBe(true);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
    expect(hasAutoReloaded()).toBe(true);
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

describe('clearReloadQueryParam（保留 history.state）', () => {
  it('清掉 __r 并保留 hash', () => {
    const replaceState = vi.fn();

    clearReloadQueryParam({
      href: 'https://hiwebtop2026.github.io/HNGK2026/?__r=1800000000000#/result',
      replaceState,
    });

    expect(replaceState).toHaveBeenCalledWith('/HNGK2026/#/result');
  });

  it('保留含 usr 的 state（usr 为对象）', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    window.history.replaceState({ usr: { path: '/result' }, key: 'abc', idx: 0 }, '', '/HNGK2026/#/result');
    replaceState.mockClear();

    clearReloadQueryParam({ href: 'https://hiwebtop2026.github.io/HNGK2026/?__r=1#/result' });

    expect(replaceState.mock.calls[0][0]).toEqual({ usr: { path: '/result' }, key: 'abc', idx: 0 });
    expect(replaceState.mock.calls[0][2]).toBe('/HNGK2026/#/result');
  });

  it('usr 为 null 时也必须保留 usr 键（架构师口径）', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    const state = { usr: null, key: 'k1', idx: 0 };
    window.history.replaceState(state, '', '/HNGK2026/#/result');
    replaceState.mockClear();

    clearReloadQueryParam({ href: 'https://hiwebtop2026.github.io/HNGK2026/?__r=1#/result' });

    const passed = replaceState.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(passed, 'usr')).toBe(true);
    expect(passed.usr).toBeNull();
    expect(passed.key).toBe('k1');
    expect(passed.idx).toBe(0);
  });

  it('当前地址没有 __r 时不做任何事（不碰 state）', () => {
    const replaceState = vi.fn();

    clearReloadQueryParam({ href: 'https://x.test/app/#/result', replaceState });

    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('启动/挂载序列：先补标记，路由初始化后再清参', () => {
  it('URL 带 __r → 补标记成功；随后清参时 state 里的 usr 仍被保留', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    window.history.replaceState({ usr: null, key: 'k9', idx: 0 }, '', '/HNGK2026/#/result?__r=1');
    const href = 'https://hiwebtop2026.github.io/HNGK2026/?__r=1#/result';

    // main.tsx：只补标记，不清参
    expect(syncReloadMarkerFromUrl(href)).toBe(true);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');

    // App.tsx 的 useEffect：路由初始化之后清参
    replaceState.mockClear();
    clearReloadQueryParam({ href });

    const passed = replaceState.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(passed, 'usr')).toBe(true);
    expect(passed.key).toBe('k9');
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

describe('常量', () => {
  it('loading 最小展示时长不小于 300ms', () => {
    expect(CHUNK_RELOAD_MIN_VISIBLE_MS).toBeGreaterThanOrEqual(300);
  });
});
