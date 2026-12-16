import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { ReactNode } from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';
import {
  CHUNK_RELOAD_MIN_VISIBLE_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  chunkReloadRuntime,
  requireModuleExport,
} from '../utils/chunkReload';

const CHUNK_MESSAGE =
  'Failed to fetch dynamically imported module: https://hiwebtop2026.github.io/HNGK2026/assets/ResultPage-abc123.js';

function ChunkBomb(): ReactNode {
  throw new TypeError(CHUNK_MESSAGE);
}

/** 模拟 preload 被拦截后 lazy 的 import 解析为 undefined，再经 requireModuleExport 抛错 */
function UndefinedModuleBomb(): ReactNode {
  requireModuleExport(undefined, 'ResultPage');
  return null;
}

function BusinessBomb(): ReactNode {
  throw new Error('昵称或密码错误');
}

const originalSessionStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');

function restoreSessionStorage(): void {
  if (originalSessionStorageDescriptor) {
    Object.defineProperty(window, 'sessionStorage', originalSessionStorageDescriptor);
  }
}

const originalReplace = chunkReloadRuntime.replace;
let replaceMock: Mock<(url?: string) => void>;

beforeEach(() => {
  replaceMock = vi.fn<(url?: string) => void>();
  chunkReloadRuntime.replace = replaceMock;
  window.sessionStorage.clear();
  // React 会把错误边界捕获的异常打到 console.error，测试里静音
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  chunkReloadRuntime.replace = originalReplace;
  restoreSessionStorage();
  window.sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderBoundary(child: ReactNode) {
  return render(<ErrorBoundary>{child}</ErrorBoundary>);
}

describe('ErrorBoundary · 发版窗口 chunk 加载失败（R1.2）', () => {
  it('首次 chunk 失败：先显示「正在加载新版本…」，最小展示窗口后才重载（带 __r）', () => {
    vi.useFakeTimers();
    renderBoundary(<ChunkBomb />);

    expect(screen.getByText('正在加载新版本…')).toBeTruthy();
    expect(replaceMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(CHUNK_RELOAD_MIN_VISIBLE_MS);
    });

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock.mock.calls[0][0]).toContain('__r=');
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
  });

  it('已自动重载过：不再 reload，落「页面已更新，请刷新」+ 刷新按钮', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');
    renderBoundary(<ChunkBomb />);

    expect(screen.getByText('页面已更新，请刷新')).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeTruthy();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('15s / 25s / 60s 后再次 404：仍不 reload，仍是手动页', () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-16T12:00:00Z').getTime();
    vi.setSystemTime(t0);
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');

    for (const elapsed of [15_000, 25_000, 60_000]) {
      vi.setSystemTime(t0 + elapsed);
      const view = renderBoundary(<ChunkBomb />);
      act(() => {
        vi.advanceTimersByTime(CHUNK_RELOAD_MIN_VISIBLE_MS);
      });

      expect(replaceMock).not.toHaveBeenCalled();
      expect(screen.getByText('页面已更新，请刷新')).toBeTruthy();

      view.unmount();
    }
  });

  it('sessionStorage 不可用：不自动重载，直接手动页', () => {
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });

    try {
      renderBoundary(<ChunkBomb />);

      expect(replaceMock).not.toHaveBeenCalled();
      expect(screen.getByText('页面已更新，请刷新')).toBeTruthy();
    } finally {
      restoreSessionStorage();
    }
  });

  it('点击「刷新页面」：走带时间戳的手动刷新，且不清除标记、不重复重载', () => {
    vi.useFakeTimers();
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');
    renderBoundary(<ChunkBomb />);

    fireEvent.click(screen.getByRole('button', { name: '刷新页面' }));
    act(() => {
      vi.advanceTimersByTime(CHUNK_RELOAD_MIN_VISIBLE_MS);
    });

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock.mock.calls[0][0]).toContain('__r=');
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1');
  });

  it('preload 非重载路径：模块 undefined 被识别为 chunk 错误，而不是通用错误页', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, '1');
    renderBoundary(<UndefinedModuleBomb />);

    expect(screen.getByText('页面已更新，请刷新')).toBeTruthy();
    expect(screen.queryByText('页面出现异常')).toBeNull();
  });

  it('普通业务异常：保留原错误页，不触发 reload', () => {
    renderBoundary(<BusinessBomb />);

    expect(screen.getByText('页面出现异常')).toBeTruthy();
    expect(screen.queryByText('页面已更新，请刷新')).toBeNull();
    expect(replaceMock).not.toHaveBeenCalled();
  });
});
