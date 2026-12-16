import { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../store/authStore';

/** 认证检查硬超时（毫秒）：超时后不自动判未登录，交由用户重试 */
export const AUTH_CHECK_TIMEOUT_MS = 5000;

type AuthCheckStatus = 'checking' | 'ready' | 'timeout';

/**
 * 检查中的占位。刷新后 checkAuth 需要异步读取 Supabase 会话，
 * 这段空窗期必须显示加载态，而不是先按「未登录」跳 #/auth。
 */
function AuthCheckingFallback() {
  return (
    <div
      data-testid="auth-checking"
      className="min-h-screen flex items-center justify-center bg-gray-50"
    >
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500" />
    </div>
  );
}

/**
 * 检查超时占位：只提供重试，不自动跳登录页。
 * 网络恢复后用户点「重试」即可重新执行 checkAuth。
 */
function AuthCheckFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      data-testid="auth-check-failed"
      className="min-h-screen flex items-center justify-center bg-gray-50 p-6"
    >
      <div className="glass rounded-2xl p-8 max-w-md w-full text-center shadow-lg">
        <p className="text-lg font-semibold text-gray-800 mb-2">登录状态检查失败</p>
        <p className="text-sm text-gray-500 mb-6">认证服务响应超时，请检查网络后重试</p>
        <button
          type="button"
          data-testid="auth-check-retry"
          onClick={onRetry}
          className="px-6 py-3 bg-gradient-to-r from-primary-600 to-primary-500 text-white rounded-xl font-medium hover:shadow-lg transition-all"
        >
          重试
        </button>
      </div>
    </div>
  );
}

/**
 * 认证守卫组件：未登录时重定向到 /auth，并携带来源路径以便登录后跳回。
 *
 * 刷新时 zustand 初始 isAuthenticated=false，若直接判定会先跳 #/auth 再跳回，
 * 造成闪烁。这里先等 checkAuth 完成，确认未登录后才重定向。
 * 检查本身有 5 秒硬超时：超时只展示失败与重试，绝不自动跳登录页。
 */
export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const location = useLocation();
  // 站内跳转时登录态已在内存中，直接放行；刷新时才需要等待 checkAuth。
  const [status, setStatus] = useState<AuthCheckStatus>(() =>
    useAuthStore.getState().isAuthenticated ? 'ready' : 'checking'
  );

  useEffect(() => {
    if (status !== 'checking') return;

    let cancelled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (cancelled) return;
      timedOut = true;
      setStatus('timeout');
    }, AUTH_CHECK_TIMEOUT_MS);

    useAuthStore
      .getState()
      .checkAuth()
      // checkAuth 内部已兜底为未登录，这里只关心「检查已结束」这一时序
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        // 已超时或已卸载：晚到的 resolve 不得再覆盖状态
        if (cancelled || timedOut) return;
        setStatus('ready');
      });

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [status]);

  if (status === 'checking') {
    return <AuthCheckingFallback />;
  }

  if (status === 'timeout') {
    return <AuthCheckFailed onRetry={() => setStatus('checking')} />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/auth" state={{ from: location.pathname }} replace />;
  }

  return <>{children}</>;
}
