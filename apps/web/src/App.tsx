import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  GitBranch,
  LoaderCircle,
  LogOut,
  Plug,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, Navigate, NavLink, Route, Routes } from "react-router-dom";
import { AuthPage } from "./AuthPage";
import { api, type Session } from "./api";
import { ErrorNotice, Loading, Modal, safeExternalUrl } from "./components";
import { messageOf } from "./model";
import { ResearchDetail } from "./ResearchDetail";
import { ResearchList } from "./ResearchList";
import { Strategies } from "./Strategies";

export function App() {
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
      </div>
    );
  return session.data.authenticated ? (
    <Workspace />
  ) : (
    <AuthPage session={session.data} />
  );
}

function Workspace() {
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
  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: async () => {
      await client.cancelQueries();
      client.setQueryData<Session>(["session"], {
        authenticated: false,
        setupRequired: false,
      });
      client.removeQueries({
        predicate: (query) => query.queryKey[0] !== "session",
      });
    },
  });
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
          <NavLink to="/strategies">
            <GitBranch size={17} />
            策略版本
          </NavLink>
        </nav>
        <div className="sidebar-footer">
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
          <button type="button" className="sidebar-action" onClick={connect}>
            <Plug size={15} />
            {runtime.data?.authenticated ? "查看连接" : "连接 Codex"}
          </button>
          <button
            type="button"
            className="sidebar-action logout-button"
            onClick={() => logout.mutate()}
            disabled={logout.isPending}
          >
            <LogOut size={15} />
            退出工作区
          </button>
          {logout.isError && (
            <p className="small-error">{messageOf(logout.error)}</p>
          )}
        </div>
      </aside>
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
