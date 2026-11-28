import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, LoaderCircle, Lock } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { api, type Session } from "./api";
import { ErrorNotice } from "./components";
import { messageOf } from "./model";

export function AuthPage({
  session,
  onConnection,
}: {
  session: Session;
  onConnection?: () => void;
}) {
  const client = useQueryClient();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [validation, setValidation] = useState("");
  const setup = session.setupRequired;
  const mutation = useMutation({
    mutationFn: () => (setup ? api.setup(password) : api.login(password)),
    onSuccess: async () => {
      setPassword("");
      setConfirmation("");
      await client.invalidateQueries({ queryKey: ["session"] });
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setValidation("");
    if (!password) {
      setValidation("请输入登录密码。");
      return;
    }
    if (setup && password.length < 12) {
      setValidation("请设置至少 12 个字符的密码。");
      return;
    }
    if (setup && password !== confirmation) {
      setValidation("两次输入的密码不一致。");
      return;
    }
    mutation.mutate();
  };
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
        <h1>{setup ? "设置工作区密码" : "登录工作区"}</h1>
        <p className="auth-description">
          {setup
            ? "首次使用，请设置此工作区的登录密码。"
            : "继续查看研究、证据与待验证的判断。"}
        </p>
        <form onSubmit={submit} className="form-stack">
          <label className="field">
            登录密码
            <input
              type="password"
              autoComplete={setup ? "new-password" : "current-password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              minLength={setup ? 12 : undefined}
              maxLength={128}
            />
          </label>
          {setup && (
            <>
              <span className="field-hint">至少 12 个字符。</span>
              <label className="field">
                确认密码
                <input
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
              : setup
                ? "创建工作区密码"
                : "登录"}
            {!mutation.isPending && <ArrowRight size={17} />}
          </button>
        </form>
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
