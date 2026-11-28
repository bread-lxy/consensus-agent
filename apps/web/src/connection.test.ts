// @vitest-environment jsdom
import "./test/setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, apiFetch, downloadExport } from "./api";
import {
  clearToken,
  getEndpoint,
  getToken,
  normalizeEndpoint,
  requestOptions,
  requestTarget,
  saveToken,
  selectEndpoint,
} from "./connection";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubEnv("VITE_DEPLOYMENT", "pages");
  vi.stubEnv("BASE_URL", "/consensus-agent-web/");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("service selection", () => {
  it.each([
    ["http://127.0.0.1:4311/", "http://127.0.0.1:4311"],
    ["http://localhost:4311", "http://localhost:4311"],
    ["http://[::1]:4311", "http://[::1]:4311"],
    [" https://agent.example.com/ ", "https://agent.example.com"],
  ])("normalizes the explicitly selected origin %s", (input, expected) => {
    expect(normalizeEndpoint(input)).toBe(expected);
  });

  it.each([
    "http://agent.example.com",
    "http://localhost.evil.example",
    "javascript:alert(1)",
    "https://user:password@agent.example.com",
    "https://agent.example.com/api",
    "https://agent.example.com?token=secret",
    "https://agent.example.com/#secret",
    "//agent.example.com",
  ])("rejects an unsafe or ambiguous service address %s", (input) => {
    expect(() => normalizeEndpoint(input)).toThrow();
  });

  it("requires an explicit choice before contacting a backend", () => {
    expect(getEndpoint()).toBeNull();
    expect(() => requestTarget("/api/session")).toThrow("请先连接");
  });

  it("isolates tokens by service and page path and removes the previous token on switching", () => {
    selectEndpoint("https://one.example.com");
    saveToken("first-session");
    expect(getToken()).toBe("first-session");
    vi.stubEnv("BASE_URL", "/other-site/");
    expect(getEndpoint()).toBeNull();
    expect(getToken()).toBeNull();
    vi.stubEnv("BASE_URL", "/consensus-agent-web/");
    selectEndpoint("https://two.example.com");
    expect(getToken()).toBeNull();
    selectEndpoint("https://one.example.com");
    expect(getToken()).toBeNull();
    expect(
      localStorage.getItem("consensus:/consensus-agent-web/:endpoint"),
    ).toBe("https://one.example.com");
    expect(JSON.stringify(localStorage)).not.toContain("first-session");
  });

  it("keeps same-origin cookie requests unchanged and omits cross-origin cookies", () => {
    vi.stubEnv("VITE_DEPLOYMENT", "");
    expect(requestTarget("/api/session")).toBe("/api/session");
    expect(requestOptions().credentials).toBe("same-origin");
    vi.stubEnv("VITE_DEPLOYMENT", "pages");
    selectEndpoint("http://127.0.0.1:4311");
    saveToken("tab-session");
    const options = requestOptions();
    expect(options.credentials).toBe("omit");
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).get("Authorization")).toBe(
      "Bearer tab-session",
    );
    expect(options).toHaveProperty("targetAddressSpace", "loopback");
  });
});

describe("authenticated remote requests", () => {
  beforeEach(() => selectEndpoint("https://agent.example.com"));

  it("obtains a bearer session through the existing password form", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        json({ authenticated: true, token: "issued-session" }),
      );
    vi.stubGlobal("fetch", fetcher);
    await api.login("研究员", "test-password-value");
    expect(fetcher).toHaveBeenCalledWith(
      "https://agent.example.com/api/auth/login",
      expect.objectContaining({
        credentials: "omit",
        body: JSON.stringify({
          username: "研究员",
          password: "test-password-value",
          transport: "bearer",
        }),
      }),
    );
    expect(getToken()).toBe("issued-session");
    expect(JSON.stringify(localStorage)).not.toContain("issued-session");
  });

  it("rejects an old cookie-only server without claiming to be logged in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ authenticated: true })),
    );
    await expect(api.login("研究员", "test-password-value")).rejects.toThrow(
      "需要更新",
    );
    expect(getToken()).toBeNull();
  });

  it("removes an expired bearer session on a protected request", async () => {
    saveToken("expired-session");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ error: "请先登录" }, 401)),
    );
    await expect(apiFetch("/api/research")).rejects.toBeInstanceOf(ApiError);
    expect(getToken()).toBeNull();
  });

  it("uses the same protected transport for downloads and never puts the token in the URL", async () => {
    saveToken("download-session");
    const fetcher = vi.fn().mockResolvedValue(new Response("report"));
    vi.stubGlobal("fetch", fetcher);
    const createObjectURL = vi.fn().mockReturnValue("blob:download");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      },
    );
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    await downloadExport("task-id", "markdown", "研究");
    expect(fetcher).toHaveBeenCalledWith(
      "https://agent.example.com/api/research/task-id/export?format=markdown",
      expect.objectContaining({ credentials: "omit" }),
    );
    expect(
      new Headers(fetcher.mock.calls[0]?.[1].headers).get("Authorization"),
    ).toBe("Bearer download-session");
    expect(click).toHaveBeenCalledOnce();
    clearToken();
  });
});
