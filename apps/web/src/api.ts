import { ConsensusClient, type AccountSession, type ServiceHealth } from "@consensus/web-client";

const configured = import.meta.env.VITE_API_ORIGIN?.trim() ?? "";
if (configured) {
  const url = new URL(configured);
  if (url.origin !== configured || (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error("网页服务地址配置无效。");
}
const origin = configured || window.location.origin;
// 与主分支使用相同的键名，保留仍然有效的登录令牌。
const tokenKey = `consensus:${import.meta.env.BASE_URL}:token:${origin}`;
const token = () => sessionStorage.getItem(tokenKey);
const transport: typeof fetch = async (input, options) => {
  const response = await fetch(input, options);
  if (response.status === 401 && !new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url, origin).pathname.startsWith("/api/auth/")) {
    sessionStorage.removeItem(tokenKey);
    window.dispatchEvent(new Event("consensus:unauthorized"));
  }
  return response;
};
export const client = new ConsensusClient({ baseUrl: `${origin}/api/v2`, credentials: configured ? "omit" : "same-origin",
  headers: () => { const headers = new Headers(); if (token()) headers.set("Authorization", `Bearer ${token()}`); return headers; }, fetch: transport });

async function request<T>(path: string, body?: unknown): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (token()) headers.set("Authorization", `Bearer ${token()}`);
  const response = await transport(`${origin}/api/${path}`, { method: body === undefined ? "GET" : "POST", headers,
    body: body === undefined ? undefined : JSON.stringify(body), credentials: configured ? "omit" : "same-origin", redirect: "error", cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message ?? data?.error ?? `服务暂时不可用（${response.status}）。`);
  return data as T;
}
async function authenticate(action: string, username: string, password: string) {
  const result = await request<{ token: string }>(`auth/${action}`, { username, password, transport: "bearer" });
  sessionStorage.setItem(tokenKey, result.token);
}
export type Session = AccountSession;
export const api = {
  session: () => request<AccountSession>("session"), health: () => request<ServiceHealth>("health"),
  login: (name: string, password: string) => authenticate("login", name, password),
  register: (name: string, password: string) => authenticate("register", name, password),
  claim: (name: string, password: string) => authenticate("claim", name, password),
  logout: async () => { await request("auth/logout", {}); sessionStorage.removeItem(tokenKey); },
};
