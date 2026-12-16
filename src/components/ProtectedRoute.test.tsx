import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import { HashRouter, Routes, Route } from 'react-router-dom';
import { ProtectedRoute } from './ProtectedRoute';
import { useAuthStore } from '../store/authStore';

const initialAuthState = useAuthStore.getState();

const LOGGED_IN_USER = {
  id: 'user-a',
  email: 'a@example.com',
  nickname: '小明',
  registeredAt: '2026-01-01T00:00:00.000Z',
};

function renderProtected() {
  return render(
    <HashRouter>
      <Routes>
        <Route
          path="/result"
          element={
            <ProtectedRoute>
              <div data-testid="plan-page">方案页</div>
            </ProtectedRoute>
          }
        />
        <Route path="/auth" element={<div data-testid="auth-page">登录页</div>} />
      </Routes>
    </HashRouter>
  );
}

beforeEach(() => {
  useAuthStore.setState(initialAuthState, true);
  window.location.hash = '#/result';
});

afterEach(() => {
  cleanup();
});

describe('ProtectedRoute 刷新时序', () => {
  it('刷新时先显示加载态，checkAuth 确认登录后才放行', async () => {
    let finishCheck!: () => void;
    const checkAuth = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCheck = () => {
            useAuthStore.setState({
              isAuthenticated: true,
              user: LOGGED_IN_USER,
              isLoading: false,
            });
            resolve();
          };
        })
    );
    useAuthStore.setState({ isAuthenticated: false, user: null, checkAuth });

    renderProtected();

    // 检查中：有加载态，且不能出现登录页 / 改哈希
    expect(screen.getByTestId('auth-checking')).not.toBeNull();
    expect(screen.queryByTestId('auth-page')).toBeNull();
    expect(window.location.hash).toBe('#/result');

    await act(async () => {
      finishCheck();
    });

    await waitFor(() => expect(screen.getByTestId('plan-page')).not.toBeNull());
    expect(screen.queryByTestId('auth-page')).toBeNull();
    expect(window.location.hash).toBe('#/result');
  });

  it('checkAuth 确认未登录后才重定向到 #/auth', async () => {
    const checkAuth = vi.fn(async () => {
      // 模拟异步读取会话后仍无有效登录态
      await Promise.resolve();
      useAuthStore.setState({ isAuthenticated: false, user: null, isLoading: false });
    });
    useAuthStore.setState({ isAuthenticated: false, user: null, checkAuth });

    renderProtected();

    expect(screen.getByTestId('auth-checking')).not.toBeNull();
    expect(screen.queryByTestId('auth-page')).toBeNull();

    await waitFor(() => expect(screen.getByTestId('auth-page')).not.toBeNull());
    expect(window.location.hash).toBe('#/auth');
  });

  it('连续 10 次刷新均不闪现 #/auth', async () => {
    for (let i = 0; i < 10; i += 1) {
      useAuthStore.setState(initialAuthState, true);
      useAuthStore.setState({
        isAuthenticated: false,
        user: null,
        checkAuth: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          useAuthStore.setState({
            isAuthenticated: true,
            user: LOGGED_IN_USER,
            isLoading: false,
          });
        }),
      });
      window.location.hash = '#/result';

      const view = renderProtected();

      expect(window.location.hash).toBe('#/result');
      expect(screen.queryByTestId('auth-page')).toBeNull();

      await waitFor(() => expect(screen.getByTestId('plan-page')).not.toBeNull());

      expect(window.location.hash).toBe('#/result');
      expect(screen.queryByTestId('auth-page')).toBeNull();

      view.unmount();
    }
  });

  it('已登录（站内跳转）时直接渲染，不重复调用 checkAuth', () => {
    const checkAuth = vi.fn(async () => undefined);
    useAuthStore.setState({
      isAuthenticated: true,
      user: LOGGED_IN_USER,
      checkAuth,
    });

    renderProtected();

    expect(screen.getByTestId('plan-page')).not.toBeNull();
    expect(screen.queryByTestId('auth-checking')).toBeNull();
    expect(checkAuth).not.toHaveBeenCalled();
  });
});
