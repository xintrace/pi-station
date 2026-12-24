import { Component, type ErrorInfo, type ReactNode } from "react";
import { getLang, translate } from "../i18n";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** 变化时重置错误状态（例如切换会话） */
  resetKey?: string | number | null;
  /** 紧凑模式：用于局部区域而不是整页 */
  compact?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/** 捕获渲染异常，避免单条畸形消息或组件异常导致整页白屏 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[pi-station] 组件渲染异常", error, info);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const lang = getLang();
    return (
      <div className={this.props.compact ? "error-boundary compact" : "error-boundary"} role="alert">
        <div className="error-boundary-title">{translate(lang, "页面出错了")}</div>
        <div className="error-boundary-desc">{translate(lang, "此区域渲染出现异常，已隔离显示。")}</div>
        <pre className="error-boundary-msg">{error.message || String(error)}</pre>
        <div className="error-boundary-actions">
          <button type="button" className="btn" onClick={() => this.setState({ error: null })}>
            {translate(lang, "重试")}
          </button>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            {translate(lang, "重新加载")}
          </button>
        </div>
      </div>
    );
  }
}
