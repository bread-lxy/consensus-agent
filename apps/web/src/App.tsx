import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  CircleHelp,
  GitBranch,
  LoaderCircle,
  Plug,
  Settings,
} from "lucide-react";
import { useEffect, useState } from "react";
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
import { ErrorNotice, Loading, Modal, safeExternalUrl } from "./components";
import { getEndpoint, isPagesDeployment } from "./connection";
import { ShellLayout } from "./layout";
import { messageOf } from "./model";
import { ResearchDetail } from "./ResearchDetail";
import { ResearchList } from "./ResearchList";
import { Strategies } from "./Strategies";
import { UsageGuide } from "./UsageGuide";

export function App() {
  const location = useLocation();
  const [endpoint, setEndpoint] = useState(getEndpoint);
  const [editing, setEditing] = useState(false);
  if (location.pathname === "/guide") return <UsageGuide />;
  if (isPagesDeployment() && (!endpoint || editing))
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
      onConnection={isPagesDeployment() ? () => setEditing(true) : undefined}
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
  const client = useQueryClient();
  const runtime = useQuery({
    queryKey: ["runtime"],
    queryFn: api.runtime,
    refetchInterval: 10_000,
  });
  const [connecting, setConnecting] = useState(false);
  const [authUrl, setAuthUrl] = useState<string>();
  const login = useMutation({
    mutationFn: api.runtimeLogin,
    onSuccess: (data) => {
      const value = data.authUrl ?? data.loginUrl ?? data.url;
      setAuthUrl(
        typeof value === "string" ? safeExternalUrl(value) : undefined,
      );
      void client.invalidateQueries({ queryKey: ["runtime"] });
    },
  });
  useEffect(() => {
    if (runtime.data?.ready) setConnecting(false);
  }, [runtime.data?.ready]);
  const connect = () => {
    setAuthUrl(undefined);
    setConnecting(true);
    login.reset();
    if (!runtime.data?.authenticated) login.mutate();
  };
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
              <NavLink to="/strategies">
                <GitBranch size={16} />
                研究方法与评估
              </NavLink>
              <NavLink to="/guide">
                <CircleHelp size={16} />
                帮助
              </NavLink>
            </nav>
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
                  className={`runtime-dot ${!runtime.isError && runtime.data?.ready ? "is-ready" : ""}`}
                />
                <span>
                  {runtime.isPending
                    ? "读取服务状态…"
                    : runtime.isError
                      ? "服务状态暂不可用"
                      : runtime.data?.ready
                        ? "研究服务已连接"
                        : "研究服务待连接"}
                </span>
                {!runtime.isError && runtime.data?.ready && (
                  <CheckCircle2 size={13} />
                )}
              </div>
              {runtime.data?.model && (
                <p className="runtime-model">{runtime.data.model}</p>
              )}
              <button
                type="button"
                className="sidebar-action"
                onClick={connect}
              >
                <Plug size={15} />
                {runtime.data?.authenticated ? "查看连接" : "连接 Codex"}
              </button>
            </div>
          </aside>
        }
      >
        <main id="workspace-main" className="workspace-main" tabIndex={-1}>
          {(runtime.isError || (runtime.data && !runtime.data.ready)) && (
            <div className="runtime-banner">
              <Plug size={16} />
              <p>
                {runtime.isError
                  ? "暂时无法读取研究服务状态。"
                  : runtime.data?.message || "研究服务尚未就绪。"}
              </p>
              <button
                type="button"
                className="text-button"
                onClick={
                  runtime.data?.authenticated
                    ? () => void runtime.refetch()
                    : connect
                }
              >
                {runtime.data?.authenticated ? "刷新状态" : "连接 Codex"}
              </button>
            </div>
          )}
          <Routes>
            <Route path="/research" element={<ResearchList />} />
            <Route path="/research/:id" element={<ResearchDetail />} />
            <Route path="/strategies" element={<Strategies />} />
            <Route path="*" element={<Navigate to="/research" replace />} />
          </Routes>
        </main>
      </ShellLayout>
      <div className="account-position">
        <AccountMenu />
      </div>
      <Modal
        open={connecting}
        onOpenChange={setConnecting}
        title="连接 Codex"
        description="使用已有账号，在官方页面完成登录。"
      >
        {login.isPending ? (
          <Loading label="正在取得登录链接…" />
        ) : login.isError ? (
          <ErrorNotice
            message={messageOf(login.error)}
            retry={() => login.mutate()}
          />
        ) : runtime.data?.ready ? (
          <p className="connection-success">
            <CheckCircle2 size={18} />
            研究服务已连接。
          </p>
        ) : authUrl ? (
          <div className="connection-instructions">
            <p>登录完成后，工作台会自动更新连接状态。</p>
            <a
              className="button button-primary"
              href={authUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              打开官方登录页面
              <ArrowUpRight size={16} />
            </a>
          </div>
        ) : (
          <p>
            {typeof login.data?.message === "string"
              ? login.data.message
              : runtime.data?.message ||
                "已请求连接，请检查研究服务的登录状态。"}
          </p>
        )}
        <footer className="form-actions">
          <button
            type="button"
            className="button button-quiet"
            onClick={() => void runtime.refetch()}
            disabled={runtime.isFetching}
          >
            {runtime.isFetching && <LoaderCircle size={15} className="spin" />}
            检查连接状态
          </button>
        </footer>
      </Modal>
    </div>
  );
}
