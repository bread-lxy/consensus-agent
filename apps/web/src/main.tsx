import { QueryClientProvider } from "@tanstack/react-query";
import { Component, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, HashRouter } from "react-router-dom";
import { Toaster } from "sonner";
import { App } from "./App";
import { isPagesDeployment } from "./connection";
import { createWorkspaceQueryClient } from "./queryClient";
import "./styles.css";

class ErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed)
      return (
        <main className="startup">
          <h1>页面暂时无法显示</h1>
          <p>请重新加载工作台。</p>
          <button
            type="button"
            className="button button-primary"
            onClick={() => window.location.reload()}
          >
            重新加载
          </button>
        </main>
      );
    return this.props.children;
  }
}
const Router = isPagesDeployment() ? HashRouter : BrowserRouter;
const root = document.getElementById("root");
if (!root) throw new Error("缺少应用挂载节点。");
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={createWorkspaceQueryClient()}>
        <Router>
          <App />
        </Router>
        <Toaster
          position="bottom-right"
          toastOptions={{ className: "workspace-toast" }}
          closeButton
        />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
