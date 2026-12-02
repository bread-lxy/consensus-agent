import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { Repository } from "../src/db/repository.js";
import { ResearchProviders, SearchInput } from "../src/research-providers.js";
import { observeNativeSearch } from "../src/runtime/native-search.js";
import { ToolSettings } from "../src/tool-settings.js";
import { createMcpHandler, taskToken } from "../src/tools.js";
import { makeEvidence } from "./domain-fixtures.js";

// Real database and HTTP MCP transport. All external research APIs are replaced by
// deterministic fixtures; these tests neither run a model nor spend API credits.
const databaseName = "consensus_architecture_test";
const testUrl = new URL(config.DATABASE_URL);
testUrl.pathname = `/${databaseName}`;
const adminUrl = new URL(config.DATABASE_URL);
adminUrl.pathname = "/postgres";
const secret = "architecture-integration-secret-only-not-a-credential";
const origin = "http://127.0.0.1:4310";
let repo: Repository;
let app: FastifyInstance;
let settings: ToolSettings;
let address: string;
let clientAddress = 20;
const sampling = {
  objective: "检查公开原始披露中的需求变化",
  propositions: ["行业需求是否增长"],
  actorTypes: ["上市公司", "行业协会"],
  regions: ["中国大陆"],
  period: "2026 年度",
  sourceTypes: ["公司公告", "机构研究"],
  inclusionRules: ["包含明确主体与观察期间"],
  exclusionRules: ["没有原始信源的转载"],
};
type Role = "researcher" | "investigator" | "writer" | "reviewer";
async function account(username = `user_${randomUUID().slice(0, 8)}`) {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    remoteAddress: `127.0.0.${++clientAddress}`,
    headers: { origin },
    payload: {
      username,
      password: "architecture-test-password",
      transport: "bearer",
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as { user: { id: string }; token: string };
}
async function task(ownerId: string | null = null) {
  return repo.createTask(
    { question: "检查行业需求公开信息与共识分歧", language: "zh" },
    {
      status: "running",
      interactionMode: "legacy",
      researchVersion: 2,
    },
    ownerId,
  );
}
async function withClient<T>(
  taskId: string,
  role: Role,
  operationId: string | undefined,
  work: (client: Client) => Promise<T>,
) {
  const client = new Client({ name: "architecture-integration", version: "1" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`/mcp/${taskId}`, address),
    {
      requestInit: {
        headers: {
          authorization: `Bearer ${taskToken(secret, taskId, role)}`,
          "x-research-role": role,
          ...(operationId ? { "x-research-operation-id": operationId } : {}),
        },
      },
    },
  );
  try {
    await client.connect(transport);
    return await work(client);
  } finally {
    await client.close();
  }
}
function call(
  taskId: string,
  name: string,
  args: Record<string, unknown>,
  options: {
    role?: Role;
    operationId?: string;
  } = {},
) {
  return withClient(
    taskId,
    options.role ?? "researcher",
    options.operationId,
    (client) => client.callTool({ name, arguments: args }),
  );
}
function data<T>(result: Awaited<ReturnType<typeof call>>): T {
  expect(result.isError).not.toBe(true);
  const content = result.content as CallToolResult["content"];
  const text = content.find((item) => item.type === "text");
  if (text?.type !== "text") throw new Error("Expected MCP JSON result");
  return JSON.parse(text.text) as T;
}
async function expectDenied(action: Promise<Awaited<ReturnType<typeof call>>>) {
  const result = await action.catch((error) => ({
    isError: true,
    content: String(error),
  }));
  expect(result.isError).toBe(true);
}
beforeAll(async () => {
  const admin = new Pool({
    connectionString: adminUrl.toString(),
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  try {
    const present = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname=$1",
      [databaseName],
    );
    if (!present.rowCount)
      await admin.query('CREATE DATABASE "consensus_architecture_test"');
  } finally {
    await admin.end();
  }
  repo = new Repository(testUrl.toString());
  await repo.initialize();
  settings = new ToolSettings(repo, secret);
  app = await createApp({
    repo,
    origin,
    toolSettings: settings,
    runtimeStatus: async () => ({
      ready: true,
      model: "no-model-test-fixture",
    }),
    loginRuntime: async () => ({}),
    enqueue: async () => {},
    cancel: async () => {},
    proposeStrategy: async () => ({}),
    evaluateStrategy: async () => ({}),
    inspectEvaluation: async () => ({}),
    activateStrategy: async () => ({}),
    mcp: createMcpHandler(repo, {
      secret,
      dataDir: "D:/AgentData/consensus-agent/architecture-test",
      toolSettings: settings,
      signalFor: () => undefined,
    }),
  });
  address = await app.listen({ port: 0, host: "127.0.0.1" });
}, 30000);
beforeEach(async () => {
  vi.restoreAllMocks();
  const identity = await repo.pool.query("SELECT current_database() AS name");
  if (identity.rows[0]?.name !== databaseName)
    throw new Error("Refusing to reset a non-test database");
  await repo.pool.query(
    "TRUNCATE research_events,research_entities,research_tasks,strategy_versions,strategy_evaluation_runs,app_sessions,app_users,app_settings RESTART IDENTITY CASCADE",
  );
  await repo.initialize();
  // If a test forgets to install an explicit fixture, fail before any external API request.
  for (const method of ["search", "fetch", "filings", "companyFacts"] as const)
    vi.spyOn(ResearchProviders.prototype, method).mockRejectedValue(
      new Error("External API calls disabled in integration tests"),
    );
});
afterAll(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
  if (repo) await repo.close();
});

describe("research role authorization", () => {
  it("binds tokens to both task and role and does not expose author writes to investigators", async () => {
    const first = await task(),
      second = await task();
    const names = await withClient(
      first.id,
      "investigator",
      undefined,
      async (client) =>
        (await client.listTools()).tools.map((tool) => tool.name),
    );
    expect(names).toContain("web_search");
    expect(names).toContain("research_state");
    expect(names).not.toContain("consensus_freeze");
    expect(names).not.toContain("hypothesis_add");
    expect(names).not.toContain("report_save");
    await expectDenied(
      call(first.id, "consensus_freeze", {}, { role: "investigator" }),
    );
    for (const [id, role] of [
      [first.id, "researcher"],
      [second.id, "investigator"],
    ] as const) {
      const response = await app.inject({
        method: "POST",
        url: `/mcp/${id}`,
        headers: {
          authorization: `Bearer ${taskToken(secret, first.id, "investigator")}`,
          "x-research-role": role,
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expect(response.statusCode).toBe(401);
    }
    expect((await repo.getBundle(first.id)).consensus).toHaveLength(0);
  });
  it("keeps reviewer input independent of author state and scopes every source read to the task", async () => {
    const first = await task(),
      second = await task();
    const own = makeEvidence(first.id),
      foreign = makeEvidence(second.id, {
        title: "other account private source",
      });
    await repo.saveEntity("evidence", own);
    await repo.saveEntity("evidence", foreign);
    const reviewer = await withClient(
      first.id,
      "reviewer",
      undefined,
      async (client) =>
        (await client.listTools()).tools.map((tool) => tool.name),
    );
    expect(reviewer).toEqual(["evidence_list"]);
    await expectDenied(
      call(first.id, "research_state", {}, { role: "reviewer" }),
    );
    const writer = await withClient(
      first.id,
      "writer",
      undefined,
      async (client) =>
        (await client.listTools()).tools.map((tool) => tool.name),
    );
    expect(writer.sort()).toEqual([
      "evidence_list",
      "research_searches",
      "research_state",
    ]);
    const state = data<{ task: { id: string }; evidence: unknown[] }>(
      await call(first.id, "research_state", {}, { role: "writer" }),
    );
    expect(state.task.id).toBe(first.id);
    expect(JSON.stringify(state)).not.toContain(foreign.id);
    expect(JSON.stringify(state)).not.toContain(own.content);
    expect(
      data(
        await call(
          first.id,
          "evidence_list",
          { ids: [foreign.id] },
          { role: "reviewer" },
        ),
      ),
    ).toEqual([]);
    expect(
      data<{ content: string }[]>(
        await call(
          first.id,
          "evidence_list",
          { ids: [own.id] },
          { role: "reviewer" },
        ),
      )[0]?.content,
    ).toBe(own.content);
  });
});

describe("durable MCP operation results", () => {
  it("commits a write and its receipt together and replays concurrent retries without a second revision", async () => {
    const research = await task(),
      operationId = randomUUID();
    const responses = await Promise.all(
      [1, 2].map(() =>
        call(research.id, "sampling_plan_save", sampling, { operationId }),
      ),
    );
    const records = responses.map((response) => data<{ id: string }>(response));
    expect(records[0]?.id).toBe(records[1]?.id);
    expect(await repo.listEntities(research.id, "sampling_plans")).toHaveLength(
      1,
    );
    expect((await repo.getTask(research.id))?.revision).toBe(1);
    const conflicting = await call(
      research.id,
      "sampling_plan_save",
      { ...sampling, objective: "尝试用相同操作编号改变研究目标" },
      { operationId },
    );
    expect(conflicting.isError).toBe(true);
    expect(JSON.stringify(conflicting)).toContain("相同操作编号");
    expect((await repo.getTask(research.id))?.revision).toBe(1);
    const restarted = new Repository(testUrl.toString());
    try {
      const receipts = await restarted.pool.query(
        "SELECT value FROM app_settings WHERE key LIKE $1",
        [`tool-operation:${research.id}:%`],
      );
      expect(receipts.rows).toHaveLength(1);
    } finally {
      await restarted.close();
    }
  }, 15000);
});

describe("sampling and source discovery", () => {
  it("rejects searches and new-task source reads before registration, then records discovery separately from evidence", async () => {
    const user = await account(),
      research = await task(user.user.id);
    vi.mocked(ResearchProviders.prototype.search).mockImplementation(
      async (raw) => {
        const input = SearchInput.parse(raw);
        return {
          provider: input.provider,
          query: input.query,
          searchedAt: new Date().toISOString(),
          requestId: null,
          results: [
            {
              title: "Synthetic filing",
              url: "https://example.org/filing",
              snippet: "fixture discovery only",
              rank: 1,
              publishedAt: "2026-11-01T00:00:00.000Z",
              dateBasis: "provider_estimate",
            },
          ],
          usage: { requests: 1 },
          warnings: [],
        };
      },
    );
    const source = makeEvidence(research.id);
    vi.mocked(ResearchProviders.prototype.fetch).mockResolvedValue({
      ...source,
      rawPath: "D:/AgentData/consensus-agent/architecture-test/fixture.html",
    });
    const query = { query: "公开资料 需求 原始公告", purpose: "sampling" };
    const premature = await call(research.id, "web_search", query);
    expect(premature.isError).toBe(true);
    expect(
      (await call(research.id, "source_fetch", { url: source.url })).isError,
    ).toBe(true);
    for (const name of ["company_filings", "company_facts"])
      expect(
        (await call(research.id, name, { cik: "320193", purpose: "sampling" }))
          .isError,
      ).toBe(true);
    expect(ResearchProviders.prototype.filings).not.toHaveBeenCalled();
    expect(ResearchProviders.prototype.companyFacts).not.toHaveBeenCalled();
    expect(ResearchProviders.prototype.search).not.toHaveBeenCalled();
    expect(ResearchProviders.prototype.fetch).not.toHaveBeenCalled();
    data(
      await call(research.id, "sampling_plan_save", sampling, {
        operationId: randomUUID(),
      }),
    );
    const discovered = data<{ searchId: string }>(
      await call(research.id, "web_search", query, { role: "investigator" }),
    );
    expect(discovered.searchId).toMatch(/^[a-f\d-]{36}$/);
    const searchesBeforeFutureRequest = vi.mocked(
      ResearchProviders.prototype.search,
    ).mock.calls.length;
    const futureQuery = await call(research.id, "web_search", {
      ...query,
      endDate: "2099-01-01",
    });
    expect(futureQuery.isError).toBe(true);
    expect(JSON.stringify(futureQuery)).toContain("截止");
    expect(ResearchProviders.prototype.search).toHaveBeenCalledTimes(
      searchesBeforeFutureRequest,
    );
    expect(await repo.listEntities(research.id, "search_records")).toHaveLength(
      1,
    );
    expect((await repo.getBundle(research.id)).evidence).toHaveLength(0);
    const fetched = data<{ id: string }>(
      await call(
        research.id,
        "source_fetch",
        { url: source.url },
        { role: "investigator" },
      ),
    );
    expect((await repo.getBundle(research.id)).evidence[0]?.id).toBe(
      fetched.id,
    );
    expect(
      data<{ id: string }>(
        await call(
          research.id,
          "source_fetch",
          { url: source.url },
          { role: "investigator" },
        ),
      ).id,
    ).toBe(fetched.id);
    expect((await repo.getBundle(research.id)).evidence).toHaveLength(1);
  });
  it("registers trusted native searches and marks unavailable source-result provenance without weakening URL checks", async () => {
    const user = await account(),
      research = await task(user.user.id);
    await expectDenied(
      call(research.id, "native_search_record", {
        nativeItemId: "invented",
        purpose: "sampling",
      }),
    );
    await repo.updateTask(research.id, {
      modelProvider: "codex:integration-fixture",
    });
    data(await call(research.id, "sampling_plan_save", sampling));
    const id = randomUUID();
    const emit = (
      nativeId: string,
      complete: boolean,
      results: unknown = null,
    ) =>
      observeNativeSearch(repo, research.id, {
        method: complete ? "item/completed" : "item/started",
        params: {
          threadId: "native-author",
          turnId: "native-turn",
          item: {
            type: "webSearch",
            id: nativeId,
            query: "公开需求原文",
            action: complete
              ? { type: "search", queries: ["公开需求原文"] }
              : { type: "other" },
            results,
          },
        },
      });
    await emit(id, false);
    await emit(id, true);
    const pending = data<{
      pendingNativeSearches: Array<{
        nativeItemId: string;
        resultCount: number | null;
      }>;
    }>(await call(research.id, "research_searches", {}));
    expect(pending.pendingNativeSearches).toEqual([
      expect.objectContaining({ nativeItemId: id, resultCount: null }),
    ]);
    await expectDenied(
      call(
        research.id,
        "native_search_record",
        { nativeItemId: id, purpose: "sampling" },
        { role: "reviewer" },
      ),
    );
    await expectDenied(
      call(research.id, "native_search_record", {
        nativeItemId: "invented",
        purpose: "sampling",
      }),
    );
    const registered = data<{ id: string; resultSetAvailable: boolean }>(
      await call(
        research.id,
        "native_search_record",
        { nativeItemId: id, purpose: "sampling" },
        { operationId: randomUUID() },
      ),
    );
    expect(registered.resultSetAvailable).toBe(false);
    const source = makeEvidence(research.id);
    vi.mocked(ResearchProviders.prototype.fetch).mockResolvedValue({
      ...source,
      rawPath: "D:/AgentData/consensus-agent/architecture-test/fixture.html",
    });
    const fetched = data<{
      metadata: { searchId: string; searchLinkVerified: boolean };
    }>(
      await call(research.id, "source_fetch", {
        url: source.url,
        searchId: registered.id,
      }),
    );
    expect(fetched.metadata).toMatchObject({
      searchId: registered.id,
      searchLinkVerified: false,
    });
    const knownId = randomUUID();
    await emit(knownId, false);
    await emit(knownId, true, [{ url: source.url, title: source.title }]);
    const known = data<{ id: string; resultSetAvailable: boolean }>(
      await call(research.id, "native_search_record", {
        nativeItemId: knownId,
        purpose: "sampling",
      }),
    );
    expect(known.resultSetAvailable).toBe(true);
    const calls = vi.mocked(ResearchProviders.prototype.fetch).mock.calls
      .length;
    await expectDenied(
      call(research.id, "source_fetch", {
        url: "https://example.com/absent-from-results",
        searchId: known.id,
      }),
    );
    expect(ResearchProviders.prototype.fetch).toHaveBeenCalledTimes(calls);
  });
  it("replays committed searches and sources without a second provider call and rejects changed retry inputs", async () => {
    const user = await account(),
      research = await task(user.user.id);
    data(await call(research.id, "sampling_plan_save", sampling));
    vi.mocked(ResearchProviders.prototype.search).mockImplementation(
      async (raw) => {
        const input = SearchInput.parse(raw);
        return {
          provider: input.provider,
          query: input.query,
          searchedAt: new Date().toISOString(),
          requestId: null,
          results: [],
          usage: { requests: 1 },
          warnings: [],
        };
      },
    );
    const searchId = randomUUID(),
      query = { query: "原始资料 需求预测", purpose: "sampling" };
    const results = await Promise.all(
      [1, 2].map(() =>
        call(research.id, "web_search", query, { operationId: searchId }),
      ),
    );
    const records = results.map((response) =>
      data<{ searchId: string }>(response),
    );
    expect(records).toHaveLength(2);
    expect(records[0]?.searchId).toBe(records[1]?.searchId);
    expect(ResearchProviders.prototype.search).toHaveBeenCalledTimes(1);
    expect(await repo.listEntities(research.id, "search_records")).toHaveLength(
      1,
    );
    expect(
      (
        await call(
          research.id,
          "web_search",
          { ...query, query: "不同的检索内容" },
          { operationId: searchId },
        )
      ).isError,
    ).toBe(true);
    expect(ResearchProviders.prototype.search).toHaveBeenCalledTimes(1);
    const source = makeEvidence(research.id),
      operationId = randomUUID();
    vi.mocked(ResearchProviders.prototype.fetch).mockResolvedValue({
      ...source,
      rawPath: "D:/AgentData/consensus-agent/architecture-test/source.html",
    });
    const first = data<{ id: string }>(
      await call(
        research.id,
        "source_fetch",
        { url: source.url },
        { operationId },
      ),
    );
    vi.mocked(ResearchProviders.prototype.fetch).mockRejectedValue(
      new Error("A committed source must not be downloaded again"),
    );
    const second = data<{ id: string }>(
      await call(
        research.id,
        "source_fetch",
        { url: source.url },
        { operationId },
      ),
    );
    expect(second.id).toBe(first.id);
    expect(ResearchProviders.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(
      (
        await call(
          research.id,
          "source_fetch",
          { url: "https://example.org/another-source" },
          { operationId },
        )
      ).isError,
    ).toBe(true);
    expect(ResearchProviders.prototype.fetch).toHaveBeenCalledTimes(1);
    expect((await repo.getBundle(research.id)).evidence).toHaveLength(1);
  }, 15000);

  it("records failed provider queries and stops spending after cancellation", async () => {
    const user = await account(),
      research = await task(user.user.id);
    data(await call(research.id, "sampling_plan_save", sampling));
    const operationId = randomUUID();
    const query = { query: "公开资料 需求趋势", purpose: "sampling" };
    const result = await call(research.id, "web_search", query, {
      operationId,
    });
    const replayed = await call(research.id, "web_search", query, {
      operationId,
    });
    expect(replayed).toEqual(result);
    expect(result.isError).toBe(true);
    const searches = await repo.listEntities<{
      id: string;
      taskId: string;
      status: string;
    }>(research.id, "search_records");
    expect(searches).toHaveLength(1);
    expect(searches[0]?.status).toBe("failed");
    await repo.updateTask(research.id, { status: "cancelled" });
    expect(
      (
        await call(research.id, "web_search", {
          query: "取消后的公开资料搜索",
          purpose: "sampling",
        })
      ).isError,
    ).toBe(true);
    expect(ResearchProviders.prototype.search).toHaveBeenCalledTimes(1);
  });
});

describe("account tool credentials", () => {
  it("authenticates settings access, encrypts API keys and returns only each account's configuration status", async () => {
    const first = await account(),
      second = await account();
    expect(
      (await app.inject({ method: "GET", url: "/api/tool-settings" }))
        .statusCode,
    ).toBe(401);
    const fakeApiKey = "test-only-tavily-secret-does-not-authenticate";
    const saved = await app.inject({
      method: "PUT",
      url: "/api/tool-settings",
      headers: { authorization: `Bearer ${first.token}`, origin },
      payload: {
        providers: { tavily: { enabled: true, apiKey: fakeApiKey } },
        limits: { subagentConcurrency: 2 },
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(fakeApiKey);
    expect(saved.json().providers.tavily).toEqual({
      enabled: true,
      keyConfigured: true,
    });
    const foreign = await app.inject({
      method: "GET",
      url: `/api/tool-settings?ownerId=${first.user.id}`,
      headers: { authorization: `Bearer ${second.token}` },
    });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.json().providers.tavily.keyConfigured).toBe(false);
    expect(
      (await settings.connection(first.user.id)).providers.tavily.apiKey,
    ).toBe(fakeApiKey);
    expect(
      (await settings.connection(second.user.id)).providers.tavily.apiKey,
    ).toBeUndefined();
    const stored = await repo.getSetting(`research-tools:v1:${first.user.id}`);
    expect(JSON.stringify(stored)).not.toContain(fakeApiKey);
    // Ciphertext is bound to account and provider through authenticated encryption.
    await repo.setSetting(`research-tools:v1:${second.user.id}`, stored);
    await expect(settings.connection(second.user.id)).rejects.toThrow(
      "无法解密",
    );
  });
});
