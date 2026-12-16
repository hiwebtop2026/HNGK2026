import { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../store/authStore';

type AuthCheckStatus = 'checking' | 'ready';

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
 * 认证守卫组件：未登录时重定向到 /auth，并携带来源路径以便登录后跳回。
 *
 * 刷新时 zustand 初始 isAuthenticated=false，若直接判定会先跳 #/auth 再跳回，
 * 造成闪烁。这里先等 checkAuth 完成，确认未登录后才重定向。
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
    useAuthStore
      .getState()
      .checkAuth()
      // checkAuth 内部已兜底为未登录，这里只关心「检查已结束」这一时序
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setStatus('ready');
      });

    return () => {
      cancelled = true;
    };
  }, [status]);

  if (status === 'checking') {
    return <AuthCheckingFallback />;
  }

  if (!isAuthenticated) {
    return <Navigate to="/auth" state={{ from: location.pathname }} replace />;
  }

  return <>{children}</>;
}
