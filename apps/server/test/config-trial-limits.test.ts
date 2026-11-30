import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const limits = [
  "TRIAL_DAILY_REQUESTS",
  "TRIAL_DAILY_TASKS_PER_ACCOUNT",
  "TRIAL_MAX_CONCURRENT_RESEARCH",
  "TRIAL_REQUESTS_PER_MINUTE",
  "MAX_CONCURRENT_RESEARCH",
] as const;

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgresql://test/test");
  vi.stubEnv("MCP_SECRET", "config-trial-test-secret-012345678901234567");
  for (const name of limits) vi.stubEnv(name, "1000");
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("administrator research limits", () => {
  it("accepts administrator limits above the former application caps", async () => {
    const { config } = await import("../src/config.js");
    for (const name of limits) expect(config[name]).toBe(1000);
  });

  it.each(limits)(
    "rejects zero for %s instead of silently changing policy",
    async (name) => {
      vi.stubEnv(name, "0");
      await expect(import("../src/config.js")).rejects.toThrow();
    },
  );

  it.each(["-1", "1.5", "invalid", "Infinity", "9007199254740992", ""])(
    "rejects invalid integer configuration: %s",
    async (value) => {
      vi.stubEnv("TRIAL_MAX_CONCURRENT_RESEARCH", value);
      await expect(import("../src/config.js")).rejects.toThrow();
    },
  );
});
