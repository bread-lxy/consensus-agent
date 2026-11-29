import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("web origin configuration", () => {
  it("accepts exact additional HTTP(S) origins with surrounding list whitespace", async () => {
    vi.stubEnv(
      "WEB_ORIGINS",
      " https://bread-lxy.github.io, http://localhost:4312 ",
    );
    vi.resetModules();
    const { config } = await import("../src/config.js");
    expect(config.WEB_ORIGINS).toEqual([
      "https://bread-lxy.github.io",
      "http://localhost:4312",
    ]);
  });
  it.each([
    "*",
    "null",
    "https://bread-lxy.github.io/project",
    "https://bread-lxy.github.io/",
    "https://bread-lxy.github.io?token=value",
    "https://name:password@bread-lxy.github.io",
    "ftp://bread-lxy.github.io",
  ])("rejects an origin that cannot be safely matched: %s", async (value) => {
    vi.stubEnv("WEB_ORIGINS", value);
    vi.resetModules();
    await expect(import("../src/config.js")).rejects.toThrow();
  });
});

