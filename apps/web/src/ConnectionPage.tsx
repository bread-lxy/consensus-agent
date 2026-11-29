import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, LoaderCircle, Plug } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { ErrorNotice } from "./components";
import {
  defaultEndpoint,
  getEndpoint,
  isLoopbackOrigin,
  normalizeEndpoint,
  selectEndpoint,
} from "./connection";
import { messageOf } from "./model";

export function ConnectionPage({
  connected,
  onConnected,
  onBack,
}: {
  connected: boolean;
  onConnected(): void;
  onBack(): void;
}) {
  const client = useQueryClient();
  const [address, setAddress] = useState(getEndpoint() ?? defaultEndpoint);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  let loopback = false;
  try {
    loopback = isLoopbackOrigin(normalizeEndpoint(address));
  } catch {
    // Incomplete input is validated when the user submits.
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const endpoint = normalizeEndpoint(address);
      const options: RequestInit & { targetAddressSpace?: "loopback" } = {
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      };
      if (isLoopbackOrigin(endpoint)) options.targetAddressSpace = "loopback";
      const response = await fetch(`${endpoint}/api/session`, options);
      if (!response.ok) throw new Error("服务暂时无法响应，请检查服务状态。");
      const session: unknown = await response.json();
      if (
        !session ||
        typeof session !== "object" ||
        !("authenticated" in session) ||
        !("setupRequired" in session) ||
        typeof session.authenticated !== "boolean" ||
        typeof session.setupRequired !== "boolean"
      )
        throw new Error("该地址没有返回 Consensus 研究服务，请检查地址。");
      await client.cancelQueries();
      selectEndpoint(endpoint);
      client.clear();
      onConnected();
    } catch (cause) {
      setError(
        cause instanceof TypeError ||
          (cause instanceof Error && cause.name === "TimeoutError")
          ? "无法连接服务。请确认服务已启动、地址正确，且服务允许当前网页访问。本机连接还需要浏览器允许访问本地网络。"
          : messageOf(cause),
      );
    } finally {
      setBusy(false);
    }
  }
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
        <h1>连接研究服务</h1>
        <p className="auth-description">
          连接常驻研究服务。连接后可创建研究、查看证据与共识，并跟踪独立复核。
        </p>
        <form onSubmit={submit} className="form-stack">
          <label className="field">
            服务地址
            <input
              type="url"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="https://agent.example.com"
              autoComplete="url"
              spellCheck={false}
              required
            />
          </label>
          <p className="field-hint connection-note">
            {loopback
              ? "这个地址连接当前设备。使用时需要保持研究服务运行；浏览器询问本地网络权限时，请选择允许。"
              : "使用常驻云端服务后，可以从其他电脑或手机访问同一工作区。服务地址由部署管理员提供。"}
          </p>
          {error && <ErrorNotice message={error} />}
          <button
            className="button button-primary auth-submit"
            type="submit"
            disabled={busy}
          >
            {busy ? (
              <LoaderCircle size={17} className="spin" />
            ) : (
              <Plug size={17} />
            )}
            {busy ? "正在连接…" : "连接服务"}
            {!busy && <ArrowRight size={17} />}
          </button>
          {connected && (
            <button
              className="button button-quiet"
              type="button"
              onClick={onBack}
              disabled={busy}
            >
              返回当前工作区
            </button>
          )}
        </form>
        <div className="connection-help">
          <Link to="/guide" className="text-button">
            使用与功能测试指南
          </Link>
        </div>
      </section>
      <p className="auth-footer">公开证据 · 共识画像 · 可验证判断</p>
    </main>
  );
}
