import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  CHUNK_RELOAD_TTL_MS,
  chunkReloadRuntime,
  clearChunkReloadMarker,
  installChunkReloadGuard,
  isChunkLoadError,
  readChunkReloadAt,
  reloadOnceForChunkLoadError,
} from './chunkReload';

const NOW = 1_800_000_000_000;

const originalReload = chunkReloadRuntime.reload;
let reloadMock: Mock<() => void>;

beforeEach(() => {
  reloadMock = vi.fn<() => void>();
  chunkReloadRuntime.reload = reloadMock;
  window.sessionStorage.clear();
});

afterEach(() => {
  chunkReloadRuntime.reload = originalReload;
  window.sessionStorage.clear();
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

  it('识别 Firefox / Safari 文案', () => {
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
  });

  it('识别 webpack 风格 ChunkLoadError 与 chunk 文案', () => {
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 12 failed.' })).toBe(true);
    expect(isChunkLoadError(new Error('Loading CSS chunk 3 failed.'))).toBe(true);
  });

  it('普通业务异常不当作 chunk 失败', () => {
    expect(isChunkLoadError(new Error('昵称或密码错误'))).toBe(false);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError({})).toBe(false);
  });
});

describe('reloadOnceForChunkLoadError', () => {
  it('首次触发：写入标记并 reload 一次', () => {
    const result = reloadOnceForChunkLoadError({ now: NOW });

    expect(result).toBe('reloaded');
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(NOW));
  });

  it('TTL 内第二次触发：不再 reload（防循环）', () => {
    reloadOnceForChunkLoadError({ now: NOW });
    const second = reloadOnceForChunkLoadError({ now: NOW + 1_000 });

    expect(second).toBe('blocked');
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('标记过期（超过 TTL）：允许再次 reload 并刷新标记', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(NOW - CHUNK_RELOAD_TTL_MS - 1));

    const result = reloadOnceForChunkLoadError({ now: NOW });

    expect(result).toBe('reloaded');
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(NOW));
  });

  it('clearChunkReloadMarker 后可以再次 reload（用户手动刷新场景）', () => {
    reloadOnceForChunkLoadError({ now: NOW });
    clearChunkReloadMarker();
    const result = reloadOnceForChunkLoadError({ now: NOW + 1_000 });

    expect(result).toBe('reloaded');
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });

  it('sessionStorage 不可用时不 reload（写不了标记，重载会无限循环）', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });

    try {
      expect(reloadOnceForChunkLoadError({ now: NOW })).toBe('unavailable');
      expect(reloadMock).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(window, 'sessionStorage', descriptor);
    }
  });
});

describe('readChunkReloadAt', () => {
  it('非法值直接清理并返回 null', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, 'not-a-number');

    expect(readChunkReloadAt(NOW)).toBeNull();
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
  });

  it('过期值清理并返回 null', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(NOW - CHUNK_RELOAD_TTL_MS));

    expect(readChunkReloadAt(NOW)).toBeNull();
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
  });

  it('TTL 内的值原样返回', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(NOW - 1_000));

    expect(readChunkReloadAt(NOW)).toBe(NOW - 1_000);
  });
});

describe('installChunkReloadGuard', () => {
  it('首次 vite:preloadError 阻止默认抛错并重载，TTL 内第二次不再拦截', () => {
    const target = new EventTarget();
    const off = installChunkReloadGuard(target as unknown as Window, reloadMock);

    const first = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(first);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(first.defaultPrevented).toBe(true);

    const second = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(second);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(false);

    off();
    const third = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(third);
    expect(third.defaultPrevented).toBe(false);
  });
});
