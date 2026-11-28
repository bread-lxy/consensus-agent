import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, LoaderCircle, Lock } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Session } from "./api";
import { ErrorNotice } from "./components";
import { messageOf } from "./model";

type Mode = "login" | "register" | "claim";
export function AuthPage({
  session,
  onConnection,
}: {
  session: Session;
  onConnection?: () => void;
}) {
  const client = useQueryClient();
  const [mode, setMode] = useState<Mode>(
    session.legacyAvailable
      ? "claim"
      : session.setupRequired
        ? "register"
        : "login",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [validation, setValidation] = useState("");
  const mutation = useMutation({
    mutationFn: () => api[mode](username.trim(), password),
    onSuccess: async () => {
      setPassword("");
      setConfirmation("");
      await client.cancelQueries();
      client.removeQueries({
        predicate: (query) => query.queryKey[0] !== "session",
      });
      client.setQueryData(["session"], await api.session());
    },
  });
  const switchMode = (next: Mode) => {
    setMode(next);
    setPassword("");
    setConfirmation("");
    setValidation("");
    mutation.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setValidation("");
    if (mode === "register" && password !== confirmation) {
      setValidation("两次输入的密码不一致。");
      return;
    }
    mutation.mutate();
  };
  const title =
    mode === "claim"
      ? "为原账号设置用户名"
      : mode === "register"
        ? "注册账号"
        : "登录工作区";
  return (
    <main className="auth-page">
      <div className="auth-brand">
        <span className="brand-mark" aria-hidden="true">
          c<span>·</span>
        </span>
        <span>Consensus</span>
      </div>
      <section className="auth-form-wrap">
        <div className="eyebrow">研究工作台</div>
        <h1>{title}</h1>
        <p className="auth-description">
          {mode === "claim"
            ? "输入原工作区密码并设置用户名，继续使用已有研究。"
            : mode === "register"
              ? "创建个人账号，与团队共用研究工作区。"
              : "继续查看研究、证据与待验证的判断。"}
        </p>
        <form onSubmit={submit} className="form-stack">
          <label className="field">
            用户名
            <input
              name="username"
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
              maxLength={32}
              autoCapitalize="none"
              spellCheck={false}
            />
          </label>
          {mode !== "login" && (
            <span className="field-hint">
              支持中文、字母、数字及 _ . -，最多 32 个字符。
            </span>
          )}
          <label className="field">
            {mode === "claim" ? "原工作区密码" : "密码"}
            <input
              name="password"
              type="password"
              autoComplete={
                mode === "register" ? "new-password" : "current-password"
              }
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              minLength={12}
              maxLength={128}
            />
          </label>
          {mode === "register" && (
            <>
              <span className="field-hint">至少 12 个字符。</span>
              <label className="field">
                确认密码
                <input
                  name="confirmation"
                  type="password"
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  required
                  maxLength={128}
                />
              </label>
            </>
          )}
          {(validation || mutation.isError) && (
            <ErrorNotice message={validation || messageOf(mutation.error)} />
          )}
          <button
            className="button button-primary auth-submit"
            type="submit"
            disabled={mutation.isPending}
          >
            {mutation.isPending ? (
              <LoaderCircle className="spin" size={17} />
            ) : (
              <Lock size={16} />
            )}
            {mutation.isPending
              ? "正在验证…"
              : mode === "claim"
                ? "保存用户名并登录"
                : mode === "register"
                  ? "注册并登录"
                  : "登录"}
            {!mutation.isPending && <ArrowRight size={17} />}
          </button>
        </form>
        <div className="auth-mode-actions">
          {mode !== "login" && (
            <button
              className="text-button"
              type="button"
              disabled={mutation.isPending}
              onClick={() => switchMode("login")}
            >
              已有账号，登录
            </button>
          )}
          {mode !== "register" && (
            <button
              className="text-button"
              type="button"
              disabled={mutation.isPending}
              onClick={() => switchMode("register")}
            >
              注册新账号
            </button>
          )}
          {session.legacyAvailable && mode !== "claim" && (
            <button
              className="text-button"
              type="button"
              disabled={mutation.isPending}
              onClick={() => switchMode("claim")}
            >
              原工作区账号设置
            </button>
          )}
        </div>
        <div className="connection-help">
          {onConnection && (
            <button
              type="button"
              className="text-button"
              onClick={onConnection}
            >
              修改服务地址
            </button>
          )}
          <Link to="/guide" className="text-button">
            使用与功能测试指南
          </Link>
        </div>
      </section>
      <p className="auth-footer">公开证据 · 共识画像 · 可验证判断</p>
    </main>
  );
}
