export const defaultEndpoint =
  import.meta.env.VITE_API_ORIGIN ??
  (import.meta.env.VITE_DEPLOYMENT === "pages" ? "" : "http://127.0.0.1:4311");

/** When Pages is built with VITE_API_ORIGIN, the public site has one backend. */
export const hasFixedEndpoint = Boolean(
  typeof import.meta.env.VITE_API_ORIGIN === "string" &&
    import.meta.env.VITE_API_ORIGIN.trim(),
);

export function isPagesDeployment(): boolean {
  return import.meta.env.VITE_DEPLOYMENT === "pages";
}

const storagePrefix = () => `consensus:${import.meta.env.BASE_URL ?? "/"}`;
const endpointKey = () => `${storagePrefix()}:endpoint`;
const tokenKey = (endpoint: string) => `${storagePrefix()}:token:${endpoint}`;

export function isLoopbackOrigin(origin: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
}

export function normalizeEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("请输入完整的服务地址，例如 https://agent.example.com。");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("服务地址只包含协议、域名与端口，不包含路径或其他参数。");
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackOrigin(url.origin))
  ) {
    throw new Error("远程服务需要 HTTPS；本机服务可以使用 HTTP。");
  }
  return url.origin;
}

export function getEndpoint(): string | null {
  if (!isPagesDeployment()) return null;
  if (hasFixedEndpoint) {
    try {
      return normalizeEndpoint(defaultEndpoint);
    } catch {
      return null;
    }
  }
  const saved = localStorage.getItem(endpointKey());
  if (!saved) return null;
  try {
    return normalizeEndpoint(saved);
  } catch {
    return null;
  }
}

export function selectEndpoint(value: string): string {
  if (hasFixedEndpoint) return getEndpoint() ?? normalizeEndpoint(value);
  const endpoint = normalizeEndpoint(value);
  const previous = getEndpoint();
  if (previous && previous !== endpoint) clearToken(previous);
  localStorage.setItem(endpointKey(), endpoint);
  return endpoint;
}

export function getToken(endpoint = getEndpoint()): string | null {
  return endpoint ? sessionStorage.getItem(tokenKey(endpoint)) : null;
}

export function saveToken(token: string): void {
  const endpoint = getEndpoint();
  if (!endpoint) throw new Error("请先连接研究服务。");
  sessionStorage.setItem(tokenKey(endpoint), token);
}

export function clearToken(endpoint = getEndpoint()): void {
  if (endpoint) sessionStorage.removeItem(tokenKey(endpoint));
}

export function requestTarget(path: string): string {
  if (!path.startsWith("/api/")) throw new Error("研究请求必须使用 API 路径。");
  if (!isPagesDeployment()) return path;
  const endpoint = getEndpoint();
  if (!endpoint) throw new Error("请先连接研究服务。");
  return `${endpoint}${path}`;
}

export function requestOptions(options: RequestInit = {}): RequestInit {
  const headers = new Headers(options.headers);
  const remote = isPagesDeployment();
  const token = remote ? getToken() : null;
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const result: RequestInit & { targetAddressSpace?: "loopback" } = {
    ...options,
    headers,
    credentials: remote ? "omit" : "same-origin",
    redirect: "error",
  };
  const endpoint = getEndpoint();
  if (remote && endpoint && isLoopbackOrigin(endpoint))
    result.targetAddressSpace = "loopback";
  return result;
}
