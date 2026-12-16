import { lazy, Suspense, useEffect } from 'react';
import { HashRouter as Router, Routes, Route, useLocation, Link } from 'react-router-dom';
import { HomePage } from '@/pages/HomePage';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { PlanRestoreGate } from '@/components/PlanRestoreGate';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { requireModuleExport, clearReloadQueryParam } from '@/utils/chunkReload';

// 路由级代码分割：首页保持同步加载，其余页面按访问时加载，
// 避免把分析/结果/专业分数/登录页的代码塞进首屏主包。
// 具名导出统一经 requireModuleExport：模块为空（preload 被拦截后 import 解析为 undefined）
// 时抛可识别的 chunk 错误，交给 ErrorBoundary 的「每会话一次重载」处理。
const ResultPage = lazy(() =>
  import('@/pages/ResultPage').then(m => ({ default: requireModuleExport<typeof m.ResultPage>(m, 'ResultPage') }))
);
const AuthPage = lazy(() =>
  import('@/pages/AuthPage').then(m => ({ default: requireModuleExport<typeof m.AuthPage>(m, 'AuthPage') }))
);
const MajorScorePage = lazy(() =>
  import('@/pages/MajorScorePage').then(m => ({ default: requireModuleExport<typeof m.MajorScorePage>(m, 'MajorScorePage') }))
);
const AnalysisPage = lazy(() =>
  import('@/pages/AnalysisPage').then(m => ({ default: requireModuleExport<typeof m.default>(m, 'default') }))
);

const APP_TITLE = '智能高考志愿助理';

function TitleSetter() {
  const location = useLocation();

  useEffect(() => {
    document.title = APP_TITLE;
  }, [location.pathname]);

  return null;
}

/** 404 兜底页面 */
function NotFoundPage() {
  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-gray-50">
      <div className="glass rounded-2xl p-8 max-w-md w-full shadow-lg text-center">
        <div className="text-6xl font-bold text-gray-300 mb-4">404</div>
        <h2 className="text-xl font-bold text-gray-800 mb-2">页面未找到</h2>
        <p className="text-sm text-gray-500 mb-6">您访问的页面不存在或已被移除</p>
        <Link
          to="/"
          className="inline-block px-6 py-3 bg-gradient-to-r from-primary-600 to-primary-500 text-white rounded-xl font-medium hover:shadow-lg transition-all"
        >
          返回首页
        </Link>
      </div>
    </div>
  );
}

/** 路由懒加载时的占位 */
function RouteFallback() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50">
      <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500" />
    </div>
  );
}

export default function App() {
  // 清理发版兜底留下的 ?__r=：必须放在路由初始化之后执行。
  // 注意首屏 HashRouter 只写入 {idx: 0}（usr 为 undefined，结构化克隆时被丢弃），
  // usr 只在站内导航后出现；这里不构造新 state，而是把 window.history.state 原样传回，
  // 因此已有 usr（哪怕是 null）不会被丢。在 main.tsx 里清时读到的是 null，会连 key 一起丢。
  useEffect(() => {
    clearReloadQueryParam();
  }, []);

  return (
    <ErrorBoundary>
      <Router>
        <TitleSetter />
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/auth" element={<AuthPage />} />
            <Route
              path="/result"
              element={
                <ProtectedRoute>
                  <PlanRestoreGate>
                    <ResultPage />
                  </PlanRestoreGate>
                </ProtectedRoute>
              }
            />
            <Route
              path="/analysis"
              element={
                <ProtectedRoute>
                  <AnalysisPage />
                </ProtectedRoute>
              }
            />
            <Route
              path="/majorscore"
              element={
                <ProtectedRoute>
                  <MajorScorePage />
                </ProtectedRoute>
              }
            />
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
        </Suspense>
      </Router>
    </ErrorBoundary>
  );
}
