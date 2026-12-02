import { describe, expect, it } from "vitest";
import { ToolSettings } from "../src/tool-settings.js";

const owner = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
function storage() {
  const values = new Map<string, unknown>();
  return {
    values,
    repo: {
      getSetting: async <T>(key: string) =>
        structuredClone(values.get(key) ?? null) as T | null,
      setSetting: async (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
      withLock: async <T>(_key: string, operation: () => Promise<T>) =>
        operation(),
    },
  };
}
describe("account research tool settings", () => {
  it("encrypts secrets and never returns ciphertext or plaintext to the client", async () => {
    const { repo, values } = storage();
    const settings = new ToolSettings(repo, "s".repeat(40));
    const saved = await settings.save(owner, {
      providers: { tavily: { apiKey: "private-api-key" } },
    });
    expect(saved.providers.tavily).toEqual({
      enabled: true,
      keyConfigured: true,
    });
    expect(JSON.stringify([...values.values()])).not.toContain(
      "private-api-key",
    );
    expect(JSON.stringify(saved)).not.toMatch(
      /private-api-key|encryptedApiKey/,
    );
    expect((await settings.connection(owner)).providers.tavily.apiKey).toBe(
      "private-api-key",
    );
    expect((await settings.get(other)).providers.tavily.keyConfigured).toBe(
      false,
    );
  });
  it("keeps omitted keys and clears only explicit null; limits update independently", async () => {
    const { repo } = storage();
    const settings = new ToolSettings(repo, "s".repeat(40));
    await settings.save(owner, {
      providers: { exa: { enabled: true, apiKey: "secret" } },
    });
    await settings.save(owner, { limits: { maxTokens: 30000000 } });
    expect((await settings.connection(owner)).providers.exa.apiKey).toBe(
      "secret",
    );
    expect((await settings.get(owner)).limits).toEqual({
      maxTokens: 30000000,
      maxToolCalls: 150,
      maxDurationMs: 3600000,
      subagentConcurrency: 3,
    });
    await settings.save(owner, { providers: { exa: { apiKey: null } } });
    expect((await settings.get(owner)).providers.exa).toEqual({
      enabled: true,
      keyConfigured: false,
    });
  });
  it("authenticates ciphertext against account and provider identity", async () => {
    const { repo, values } = storage();
    const settings = new ToolSettings(repo, "s".repeat(40));
    await settings.save(owner, { providers: { tavily: { apiKey: "secret" } } });
    values.set(
      `research-tools:v1:${other}`,
      structuredClone(values.get(`research-tools:v1:${owner}`)),
    );
    await expect(settings.connection(other)).rejects.toThrow("无法解密");
    await expect(
      new ToolSettings(repo, "x".repeat(40)).connection(owner),
    ).rejects.toThrow("无法解密");
  });
  it("rejects invalid execution limits and unknown configuration fields", async () => {
    const { repo } = storage();
    const settings = new ToolSettings(repo, "s".repeat(40));
    await expect(
      settings.save(owner, { limits: { subagentConcurrency: 4 } }),
    ).rejects.toThrow();
    await expect(
      settings.save(owner, {
        providers: { tavily: { baseUrl: "http://localhost" } },
      }),
    ).rejects.toThrow();
    await expect(settings.save("another/account", {})).rejects.toThrow();
  });
});
