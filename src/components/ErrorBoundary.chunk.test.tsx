import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { ReactNode } from 'react';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';
import {
  CHUNK_RELOAD_STORAGE_KEY,
  CHUNK_RELOAD_TTL_MS,
  chunkReloadRuntime,
} from '../utils/chunkReload';

const CHUNK_MESSAGE =
  'Failed to fetch dynamically imported module: https://hiwebtop2026.github.io/HNGK2026/assets/ResultPage-abc123.js';

function ChunkBomb(): ReactNode {
  throw new TypeError(CHUNK_MESSAGE);
}

function BusinessBomb(): ReactNode {
  throw new Error('昵称或密码错误');
}

const originalReload = chunkReloadRuntime.reload;
let reloadMock: Mock<() => void>;

beforeEach(() => {
  reloadMock = vi.fn<() => void>();
  chunkReloadRuntime.reload = reloadMock;
  window.sessionStorage.clear();
  // React 会把错误边界捕获的异常打到 console.error，测试里静音
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  chunkReloadRuntime.reload = originalReload;
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('ErrorBoundary · 发版窗口 chunk 加载失败', () => {
  it('首次 chunk 失败：自动 reload 一次并写入防循环标记', () => {
    render(
      <ErrorBoundary>
        <ChunkBomb />
      </ErrorBoundary>
    );

    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).not.toBeNull();
  });

  it('TTL 内第二次失败：不再 reload，显示「页面已更新，请刷新」与刷新按钮', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(Date.now()));

    render(
      <ErrorBoundary>
        <ChunkBomb />
      </ErrorBoundary>
    );

    expect(reloadMock).not.toHaveBeenCalled();
    expect(screen.getByText('页面已更新，请刷新')).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新页面' })).toBeTruthy();
  });

  it('标记已过期：再次失败仍允许自动 reload', () => {
    window.sessionStorage.setItem(
      CHUNK_RELOAD_STORAGE_KEY,
      String(Date.now() - CHUNK_RELOAD_TTL_MS - 1_000)
    );

    render(
      <ErrorBoundary>
        <ChunkBomb />
      </ErrorBoundary>
    );

    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('点击「刷新页面」：清掉标记并手动 reload', () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(Date.now()));

    render(
      <ErrorBoundary>
        <ChunkBomb />
      </ErrorBoundary>
    );

    fireEvent.click(screen.getByRole('button', { name: '刷新页面' }));

    expect(window.sessionStorage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBeNull();
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('sessionStorage 不可用：不自动重载，直接给「页面已更新，请刷新」兜底', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });

    try {
      render(
        <ErrorBoundary>
          <ChunkBomb />
        </ErrorBoundary>
      );

      expect(reloadMock).not.toHaveBeenCalled();
      expect(screen.getByText('页面已更新，请刷新')).toBeTruthy();
      expect(screen.getByRole('button', { name: '刷新页面' })).toBeTruthy();
    } finally {
      if (descriptor) Object.defineProperty(window, 'sessionStorage', descriptor);
    }
  });

  it('普通业务异常：保留原错误页，不触发 reload', () => {
    render(
      <ErrorBoundary>
        <BusinessBomb />
      </ErrorBoundary>
    );

    expect(screen.getByText('页面出现异常')).toBeTruthy();
    expect(screen.queryByText('页面已更新，请刷新')).toBeNull();
    expect(reloadMock).not.toHaveBeenCalled();
  });
});
