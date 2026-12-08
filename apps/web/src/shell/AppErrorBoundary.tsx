import { Component, type ErrorInfo, type ReactNode } from "react";
import { isChunkLoadError, triggerOnceChunkReload } from "../lib/lazyWithReload.js";

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  error: Error | null;
  reloadingChunk: boolean;
}

/**
 * Prevents blank black screens on unexpected runtime or stale dynamic-chunk errors
 * by triggering a one-shot reload on chunk mismatch or rendering a recovery card.
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = {
    error: null,
    reloadingChunk: false
  };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    const reloadingChunk = isChunkLoadError(error) && triggerOnceChunkReload();
    return { error, reloadingChunk };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ThoughtTour] Uncaught UI error:", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    if (this.state.reloadingChunk) {
      return (
        <div className="app-error-fallback" role="status">
          <div className="app-error-card">
            <h2>正在刷新最新工作台资源…</h2>
            <p>检测到页面静态资源已更新，正在自动重新加载。</p>
          </div>
        </div>
      );
    }

    return (
      <div className="app-error-fallback" role="alert">
        <div className="app-error-card">
          <h2>界面渲染出现异常</h2>
          <p>{this.state.error.message || "未知渲染错误"}</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => window.location.reload()}
          >
            刷新页面恢复
          </button>
        </div>
      </div>
    );
  }
}
