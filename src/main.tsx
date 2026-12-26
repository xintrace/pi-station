import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { WatchPage } from "./components/WatchPage";
import "highlight.js/styles/github.css";
import "./hljs-dark.css";
import "./styles.css";

// 只读围观链接（/watch/<token>）走独立页面，完全不挂载主 App（不会发起任何全局会话/RPC 请求）
const isWatchRoute = window.location.pathname.startsWith("/watch/");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {isWatchRoute ? <WatchPage /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
