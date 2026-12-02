import { useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  CheckCircle2,
  CircleHelp,
  GitBranch,
  Plug,
  Settings,
  Sprout,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import {
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";
import { AccountMenu } from "./AccountMenu";
import { AuthPage } from "./AuthPage";
import { AccountContext } from "./account";
import { api } from "./api";
import { ConnectionPage } from "./ConnectionPage";
import { ErrorNotice, Loading } from "./components";
import { getEndpoint, hasFixedEndpoint, isPagesDeployment } from "./connection";
import { Evolution } from "./Evolution";
import { ShellLayout } from "./layout";
import { ModelSettings } from "./ModelSettings";
import { messageOf } from "./model";
import { ResearchDetail } from "./ResearchDetail";
import { ResearchList } from "./ResearchList";
import { ResearchTools } from "./ResearchTools";
import { Strategies } from "./Strategies";
import { UsageGuide } from "./UsageGuide";

export function App() {
  const location = useLocation();
  const [endpoint, setEndpoint] = useState(getEndpoint);
  const [editing, setEditing] = useState(false);
  if (location.pathname === "/guide") return <UsageGuide />;
  if (isPagesDeployment() && !hasFixedEndpoint && (!endpoint || editing))
    return (
      <ConnectionPage
        connected={Boolean(endpoint)}
        onBack={() => setEditing(false)}
        onConnected={() => {
          setEndpoint(getEndpoint());
          setEditing(false);
        }}
      />
    );
  return (
    <ConnectedApp
      onConnection={
        isPagesDeployment() && !hasFixedEndpoint
          ? () => setEditing(true)
          : undefined
      }
    />
  );
}

function ConnectedApp({ onConnection }: { onConnection?: () => void }) {
  const session = useQuery({
    queryKey: ["session"],
    queryFn: api.session,
    retry: 1,
    staleTime: 30_000,
  });
  if (session.isPending)
    return (
      <div className="startup">
        <span className="startup-brand">Consensus</span>
        <Loading label="正在连接工作区…" />
      </div>
    );
  if (session.isError)
    return (
      <div className="startup">
        <span className="startup-brand">Consensus</span>
        <ErrorNotice
          message={messageOf(session.error)}
          retry={() => void session.refetch()}
        />
        {onConnection && (
          <button
            type="button"
            className="button button-quiet"
            onClick={onConnection}
          >
            修改服务地址
          </button>
        )}
        <Link to="/guide" className="text-button">
          使用与功能测试指南
        </Link>
      </div>
    );
  return session.data.authenticated && session.data.user?.username ? (
    <AccountContext.Provider
      key={session.data.user.id}
      value={session.data.user}
    >
      <Workspace onConnection={onConnection} />
    </AccountContext.Provider>
  ) : (
    <AuthPage session={session.data} onConnection={onConnection} />
  );
}

function Workspace({ onConnection }: { onConnection?: () => void }) {
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const runtime = useQuery({
    queryKey: ["runtime"],
    queryFn: api.runtime,
    refetchInterval: 10_000,
  });
  return (
    <div className="app-shell">
      <a href="#workspace-main" className="skip-link">
        跳至内容
      </a>
      <ShellLayout
        sidebar={
          <aside className="sidebar">
            <Link to="/research" className="brand">
              <span className="brand-mark" aria-hidden="true">
                c<span>·</span>
              </span>
              <span>
                Consensus<small>研究工作台</small>
              </span>
            </Link>
            <nav className="main-nav" aria-label="主要导航">
              <NavLink to="/research">
                <BookOpen size={17} />
                研究任务
              </NavLink>
            </nav>
            <nav className="secondary-nav" aria-label="工作台设置">
              <button
                type="button"
                className={`sidebar-nav-button ${modelSettingsOpen ? "is-active" : ""}`}
                aria-haspopup="dialog"
                aria-expanded={modelSettingsOpen}
                onClick={() => setModelSettingsOpen(true)}
              >
                <Settings size={16} />
                模型设置
              </button>
              <NavLink to="/tools">
                <Wrench size={16} />
                研究工具
              </NavLink>
              <NavLink to="/evolution">
                <Sprout size={16} />
                RSI 自进化
              </NavLink>
              <NavLink to="/strategies">
                <GitBranch size={16} />
                研究方法与评估
              </NavLink>
              <NavLink to="/guide">
                <CircleHelp size={16} />
                帮助
              </NavLink>
            </nav>
            <div id="sidebar-network" className="sidebar-network" />
            <div className="sidebar-footer">
              {onConnection && (
                <button
                  type="button"
                  className="sidebar-action"
                  onClick={onConnection}
                >
                  <Settings size={15} />
                  服务地址
                </button>
              )}
              <div className="runtime-summary">
                <span
                  className={`runtime-dot ${!runtime.isError && runtime.data ? "is-ready" : ""}`}
                />
                <span>
                  {runtime.isPending
                    ? "读取服务状态…"
                    : runtime.isError
                      ? "服务状态暂不可用"
                      : "研究服务已连接"}
                </span>
                {!runtime.isError && runtime.data && <CheckCircle2 size={13} />}
              </div>
            </div>
          </aside>
        }
      >
        <main id="workspace-main" className="workspace-main" tabIndex={-1}>
          {(runtime.isError || (runtime.data && !runtime.data.ready)) && (
            <div className="runtime-banner" role="status" aria-live="polite">
              <Plug size={16} />
              <p>
                {runtime.isError
                  ? "暂时无法读取研究服务状态。"
                  : runtime.data?.message || "研究服务已连接，请配置可用模型。"}
              </p>
              <button
                type="button"
                className="text-button"
                onClick={() => void runtime.refetch()}
              >
                刷新状态
              </button>
              {!runtime.isError && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setModelSettingsOpen(true)}
                >
                  模型设置
                </button>
              )}
            </div>
          )}
          <Routes>
            <Route path="/research" element={<ResearchList />} />
            <Route path="/research/:id" element={<ResearchDetail />} />
            <Route path="/strategies" element={<Strategies />} />
            <Route path="/evolution" element={<Evolution />} />
            <Route path="/tools" element={<ResearchTools />} />
            <Route path="*" element={<Navigate to="/research" replace />} />
          </Routes>
        </main>
      </ShellLayout>
      <ModelSettings
        open={modelSettingsOpen}
        onOpenChange={setModelSettingsOpen}
      />
      <div className="account-position">
        <AccountMenu />
      </div>
    </div>
  );
}
