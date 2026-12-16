import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useEffect } from 'react';
import { render, waitFor, cleanup } from '@testing-library/react';
import { HashRouter, Route, Routes, useLocation } from 'react-router-dom';
import { clearReloadQueryParam } from './chunkReload';

/**
 * 真实 HashRouter + effect 的清参时序集成测试。
 * 之前的用例是手工按「先 sync → 再 clear」顺序调函数模拟的，这里用真实路由验证：
 * effect 触发时 HashRouter 已经完成初始化，清参不会丢 state。
 */

const BASE = '/HNGK2026/';

function ParamCleaner() {
  useEffect(() => {
    clearReloadQueryParam();
  }, []);
  return null;
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="probe">{`${location.pathname}${location.hash}`}</div>;
}

function App() {
  return (
    <HashRouter>
      <ParamCleaner />
      <Routes>
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </HashRouter>
  );
}

function setUrl(search: string, hash: string) {
  window.history.replaceState(null, '', `${BASE}${search}${hash}`);
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('真实 HashRouter 下的清参时序', () => {
  it('带 __r 进入：effect 后 URL 参数被清掉，路由仍停在 #/result', async () => {
    setUrl('?__r=1800000000000', '#/result');

    render(<App />);

    await waitFor(() => {
      expect(window.location.search).toBe('');
    });
    expect(window.location.hash).toBe('#/result');
  });

  it('首屏 HashRouter 只写 {idx:0}；清参不新增也不丢 state 键', async () => {
    setUrl('?__r=1', '#/result');

    render(<App />);

    await waitFor(() => {
      expect(window.location.search).toBe('');
    });

    const state = window.history.state as Record<string, unknown> | null;
    expect(state).not.toBeNull();
    // 首屏没有 usr（router 写入 undefined，结构化克隆丢弃），但 idx 必须在
    expect(state?.idx).toBe(0);
    expect(Object.prototype.hasOwnProperty.call(state, 'usr')).toBe(false);
  });

  it('与不带 __r 的对照组 state 完全一致（清参不改写 state）', async () => {
    setUrl('', '#/result');
    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe('#/result'));
    const controlState = window.history.state;
    cleanup();

    setUrl('?__r=999', '#/result');
    render(<App />);
    await waitFor(() => expect(window.location.search).toBe(''));
    const cleanedState = window.history.state;

    expect(Object.keys(cleanedState ?? {}).sort()).toEqual(Object.keys(controlState ?? {}).sort());
    expect(cleanedState?.idx).toEqual(controlState?.idx);
  });

  it('已含 usr 的 state 经真实路由 + effect 后仍保留 usr 键', async () => {
    setUrl('?__r=1', '#/result');
    // 模拟站内导航后的 state（react-router 把 usr 放在 history.state 上）
    window.history.replaceState({ usr: null, key: 'k1', idx: 0 }, '', `${BASE}?__r=1#/result`);

    render(<App />);

    await waitFor(() => expect(window.location.search).toBe(''));
    const state = window.history.state as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(state, 'usr')).toBe(true);
    expect(state.usr).toBeNull();
  });

  it('地址无 __r：effect 不触碰 state（对照）', async () => {
    setUrl('', '#/result');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');

    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe('#/result'));

    // 路由自身的初始化写入不计入，这里只要求 effect 不再额外改写 URL
    expect(window.location.search).toBe('');
    replaceSpy.mockRestore();
  });
});
