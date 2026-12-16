import { Component, type ReactNode, type ErrorInfo } from 'react';
import {
  CHUNK_RELOAD_MIN_VISIBLE_MS,
  isChunkLoadError,
  markAutoReloaded,
  reloadWithCacheBust,
} from '../utils/chunkReload';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  /** 已触发自动重载，正在等新页面加载（白屏期给最小反馈） */
  chunkReloading: boolean;
}

/**
 * 错误边界：捕获子组件渲染异常，展示友好错误页，避免整页白屏。
 *
 * 发版窗口期特例（R1.1）：动态导入的 chunk 已被新产物替换（404）时，
 * 每会话最多自动重载一次；第二次失败只展示「页面已更新，请刷新」，
 * 不再 reload（避免循环白屏），由用户手动刷新。
 */
export class ErrorBoundary extends Component<Props, State> {
  /** 自动重载的延迟句柄（保证「正在加载新版本…」至少展示 CHUNK_RELOAD_MIN_VISIBLE_MS） */
  private reloadTimer: number | null = null;

  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null, chunkReloading: false };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, chunkReloading: false };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    if (import.meta.env.DEV) {
      console.error('[ErrorBoundary] 捕获渲染异常:', error, errorInfo);
    }
    if (!isChunkLoadError(error)) return;
    // 每会话最多一次：blocked/unavailable 直接落手动页
    if (markAutoReloaded() !== 'marked') return;
    this.setState({ chunkReloading: true });
    // 最小展示窗口：reload 往往 < 200ms，先让「正在加载新版本…」绘制出来再跳
    this.reloadTimer = window.setTimeout(() => {
      this.reloadTimer = null;
      reloadWithCacheBust();
    }, CHUNK_RELOAD_MIN_VISIBLE_MS);
  }

  componentWillUnmount(): void {
    if (this.reloadTimer !== null) {
      window.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null, chunkReloading: false });
    // 跳转回首页
    window.location.hash = '#/';
  };

  /** 手动刷新：同样带时间戳，绕开 gh-pages index.html 的 max-age 缓存 */
  handleReload = () => {
    if (this.reloadTimer !== null) {
      window.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    reloadWithCacheBust();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    // 发版窗口期：资源已更新，不当作业务异常
    if (isChunkLoadError(this.state.error)) {
      if (this.state.chunkReloading) {
        return (
          <div className="min-h-screen flex flex-col items-center justify-center bg-gray-50 gap-3">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500" />
            <p className="text-sm text-gray-500">正在加载新版本…</p>
          </div>
        );
      }

      return (
        <div className="min-h-screen flex items-center justify-center p-6 bg-gray-50">
          <div className="glass rounded-2xl p-8 max-w-md w-full shadow-lg text-center">
            <div className="w-16 h-16 rounded-full bg-primary-50 flex items-center justify-center mx-auto mb-4">
              <svg className="w-8 h-8 text-primary-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </div>
            <h2 className="text-xl font-bold text-gray-800 mb-2">页面已更新，请刷新</h2>
            <p className="text-sm text-gray-500 mb-6">
              检测到新版本已发布，当前页面引用的资源已失效。刷新后即可继续操作。
            </p>
            <button
              onClick={this.handleReload}
              className="w-full px-6 py-3 bg-gradient-to-r from-primary-600 to-primary-500 text-white rounded-xl font-medium hover:shadow-lg transition-all"
            >
              刷新页面
            </button>
            <button
              onClick={this.handleReset}
              className="w-full mt-3 px-6 py-2 text-sm text-gray-500 hover:text-gray-700 transition-colors"
            >
              返回首页
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-gray-50">
        <div className="glass rounded-2xl p-8 max-w-md w-full shadow-lg text-center">
          <div className="w-16 h-16 rounded-full bg-red-100 flex items-center justify-center mx-auto mb-4">
            <svg className="w-8 h-8 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <h2 className="text-xl font-bold text-gray-800 mb-2">页面出现异常</h2>
          <p className="text-sm text-gray-500 mb-6">
            抱歉，程序遇到了一个错误。您可以尝试返回首页重新操作。
          </p>
          {import.meta.env.DEV && this.state.error && (
            <pre className="text-left text-xs bg-gray-100 p-3 rounded-lg mb-4 overflow-auto max-h-40 text-red-600">
              {this.state.error.message}
            </pre>
          )}
          <button
            onClick={this.handleReset}
            className="w-full px-6 py-3 bg-gradient-to-r from-primary-600 to-primary-500 text-white rounded-xl font-medium hover:shadow-lg transition-all"
          >
            返回首页
          </button>
        </div>
      </div>
    );
  }
}
