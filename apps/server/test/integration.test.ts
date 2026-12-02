import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { ResearchBundle } from "@consensus/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import MarkdownIt from "markdown-it";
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
import { Auth } from "../src/auth.js";
import { config } from "../src/config.js";
import { ConversationService } from "../src/conversation.js";
import { Repository } from "../src/db/repository.js";
import { DomainError, ResearchService } from "../src/domain/index.js";
import { contextHash } from "../src/domain/integrity.js";
import { EvolutionSigner } from "../src/evolution/cloud.js";
import { TitleService } from "../src/titles.js";
import { createMcpHandler, taskToken } from "../src/tools.js";
import {
  claimInput,
  defaultCriteria,
  makeEvidence,
} from "./domain-fixtures.js";

// Real PostgreSQL/Fastify/MCP integration; model execution is a stub and creates no research results.
const databaseName = "consensus_agent_test";
const testUrl = new URL(config.DATABASE_URL);
testUrl.pathname = `/${databaseName}`;
const adminUrl = new URL(config.DATABASE_URL);
adminUrl.pathname = "/postgres";
const testSecret = "integration-test-mcp-secret-not-a-real-credential";
const origin = "http://127.0.0.1:4310";
const pagesOrigin = "https://bread-lxy.github.io";
let repo: Repository, app: FastifyInstance, address: string;
const enqueued: string[] = [];
let setupClient = 1;
let currentOwnerId: string | null = null;
async function emptyTestDatabase() {
  const result = await repo.pool.query("SELECT current_database() AS name");
  if (result.rows[0]?.name !== databaseName)
    throw new Error(
      "Refusing to modify a database other than consensus_agent_test",
    );
  await repo.pool.query(
    "TRUNCATE research_events,research_entities,research_tasks,strategy_versions,strategy_evaluation_runs,app_sessions,app_users,app_settings RESTART IDENTITY CASCADE",
  );
  await repo.initialize();
  enqueued.length = 0;
  currentOwnerId = null;
}
async function ownerCookie() {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/setup",
    // The rate limiter outlives database resets; each test represents a new client.
    remoteAddress: `127.0.0.${++setupClient}`,
    headers: { origin },
    payload: { username: "研究员", password: "integration-password-only" },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    authenticated: true,
    user: { username: "研究员" },
  });
  currentOwnerId = response.json().user.id as string;
  const header = response.headers["set-cookie"];
  if (typeof header !== "string")
    throw new Error("Expected one owner session cookie");
  return header.split(";", 1)[0]!;
}
async function newTask(status: "running" | "cancelled" = "running") {
  const task = await repo.createTask(
    {
      question: "数据库集成测试：公开材料是否支持需求变化？",
      language: "zh",
    },
    {},
    currentOwnerId,
  );
  return repo.updateTask(task.id, { status });
}
beforeAll(async () => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  try {
    const present = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname=$1",
      [databaseName],
    );
    if (!present.rowCount)
      await admin.query('CREATE DATABASE "consensus_agent_test"');
  } finally {
    await admin.end();
  }
  repo = new Repository(testUrl.toString());
  await repo.initialize();
  app = await createApp({
    evolutionPublicKey: new EvolutionSigner(testSecret).publicKey,
    repo,
    origin,
    additionalOrigins: [pagesOrigin],
    runtimeStatus: async () => ({
      ready: true,
      authenticated: true,
      model: "integration-stub",
      version: "test",
      message: "Software test stub only",
    }),
    loginRuntime: async () => ({ stub: true }),
    enqueue: async (id) => {
      if (!(await repo.getTask(id)))
        throw new DomainError("TASK_NOT_FOUND", "研究任务不存在", {}, 404);
      enqueued.push(id);
    },
    cancel: async (id) => {
      if (!(await repo.getTask(id)))
        throw new DomainError("TASK_NOT_FOUND", "研究任务不存在", {}, 404);
      await repo.updateTask(id, { status: "cancelled" });
    },
    proposeStrategy: async () => ({ stub: true }),
    evaluateStrategy: async () => ({ stub: true }),
    inspectEvaluation: async () => ({ stub: true }),
    activateStrategy: async () => ({ stub: true }),
    mcp: createMcpHandler(repo, {
      secret: testSecret,
      dataDir: tmpdir(),
      signalFor: () => undefined,
    }),
  });
  address = await app.listen({ port: 0, host: "127.0.0.1" });
}, 30000);
beforeEach(async () => {
  await emptyTestDatabase();
});
afterAll(async () => {
  if (app) await app.close();
  if (repo) await repo.close();
});

describe("transactional persistence", () => {
  it("rolls back entities, task versions and unpublished events together", async () => {
    const task = await newTask(),
      events: unknown[] = [];
    const listener = (event: unknown) => events.push(event);
    repo.bus.on(task.id, listener);
    try {
      await expect(
        repo.withTaskTransaction(task.id, async (scoped) => {
          await scoped.saveEntity("evidence", makeEvidence(task.id));
          await scoped.updateTask(task.id, { revision: 1 });
          await scoped.appendEvent(task.id, "test.rollback", { value: 1 });
          expect(events).toHaveLength(0);
          throw new Error("deliberate transaction rollback");
        }),
      ).rejects.toThrow("deliberate transaction rollback");
      expect((await repo.getBundle(task.id)).evidence).toHaveLength(0);
      expect((await repo.getTask(task.id))!.revision).toBe(0);
      expect(await repo.listEvents(task.id)).toHaveLength(0);
      expect(events).toHaveLength(0);
    } finally {
      repo.bus.off(task.id, listener);
    }
  });
  it("broadcasts committed events only after other connections can read the data", async () => {
    const task = await newTask(),
      observations: Promise<number>[] = [];
    let inside = true;
    const listener = () => {
      expect(inside).toBe(false);
      observations.push(repo.getTask(task.id).then((value) => value!.revision));
    };
    repo.bus.on(task.id, listener);
    try {
      await repo.withTaskTransaction(task.id, async (scoped) => {
        await scoped.updateTask(task.id, { revision: 1 });
        await scoped.appendEvent(task.id, "test.commit", {});
        expect(observations).toHaveLength(0);
        inside = false;
      });
      expect(await Promise.all(observations)).toEqual([1]);
    } finally {
      repo.bus.off(task.id, listener);
    }
  });
  it("serializes strategy preparation across independent database connections", async () => {
    const second = new Repository(testUrl.toString());
    let active = 0,
      maximum = 0;
    try {
      await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          (index % 2 ? repo : second).withLock(
            "integration-strategy-panel",
            async () => {
              active++;
              maximum = Math.max(maximum, active);
              await (index % 2 ? repo : second).pool.query(
                "SELECT pg_sleep(0.02)",
              );
              active--;
            },
          ),
        ),
      );
      expect(maximum).toBe(1);
    } finally {
      await second.close();
    }
  });
  it("releases waiting lock connections so an owner can query through a two-connection pool", async () => {
    const pool = new Pool({
      connectionString: testUrl.toString(),
      max: 2,
      connectionTimeoutMillis: 2000,
      statement_timeout: 2000,
    });
    const small = new Repository(pool);
    let enterOwner!: () => void;
    let allowOwnerQuery!: () => void;
    const entered = new Promise<void>((resolve) => {
      enterOwner = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      allowOwnerQuery = resolve;
    });
    const pending: Promise<number>[] = [];
    let active = 0;
    let maximum = 0;
    const key = `integration-small-pool-${randomUUID()}`;
    const queryInsideLock = async (index: number) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        if (index === 0) {
          enterOwner();
          await proceed;
        }
        const result = await pool.query<{ value: number }>(
          "SELECT $1::integer AS value, pg_sleep(0.01)",
          [index],
        );
        return result.rows[0]!.value;
      } finally {
        active--;
      }
    };
    try {
      // Repeat official migrations through the same small pool; initialization must be idempotent.
      await small.initialize();
      await small.initialize();
      pending.push(small.withLock(key, () => queryInsideLock(0)));
      await entered;
      for (let index = 1; index <= 6; index++)
        pending.push(small.withLock(key, () => queryInsideLock(index)));
      // The owner holds one connection; contenders have exhausted the other before its query starts.
      expect(pool.waitingCount).toBeGreaterThan(0);
      allowOwnerQuery();
      expect(await Promise.all(pending)).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(maximum).toBe(1);
      expect(pool.waitingCount).toBe(0);
      expect(pool.totalCount).toBeLessThanOrEqual(2);
    } finally {
      allowOwnerQuery();
      await Promise.allSettled(pending);
      await small.close();
    }
  }, 15000);
  it("releases a named database lock after preparation fails", async () => {
    const second = new Repository(testUrl.toString());
    try {
      await expect(
        repo.withLock("integration-failed-preparation", async () => {
          throw new Error("intentional preparation failure");
        }),
      ).rejects.toThrow("intentional preparation failure");
      expect(
        await second.withLock(
          "integration-failed-preparation",
          async () => "acquired",
        ),
      ).toBe("acquired");
    } finally {
      await second.close();
    }
  });
  it("serializes concurrent domain mutations across different service instances", async () => {
    const task = await newTask(),
      evidence = makeEvidence(task.id);
    await repo.saveEntity("evidence", evidence);
    await new ResearchService(repo).freezeCriteria(task.id, {
      criteria: defaultCriteria,
    });
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        new ResearchService(repo).addClaim(
          task.id,
          claimInput(evidence.id, `数据库测试机构 ${index}`),
        ),
      ),
    );
    const bundle = await repo.getBundle(task.id);
    expect(bundle.claims).toHaveLength(8);
    expect(bundle.task.revision).toBe(9);
    expect(
      (await repo.listEvents(task.id)).filter((e) => e.type === "claim.added"),
    ).toHaveLength(8);
  });
});
describe("owner authentication and HTTP boundaries", () => {
  it("publishes only the runner verification key while execution remains authenticated", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/evolution/runner-key",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(new EvolutionSigner(testSecret).publicKey);
    expect(response.body).not.toContain(testSecret);
    expect(
      (await app.inject({ method: "POST", url: "/api/evolution/diagnostics" }))
        .statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/api/evolution" })).statusCode,
    ).toBe(401);
  });
  it("makes owner initialization atomic under competing setup requests", async () => {
    const auth = new Auth(repo),
      passwords = ["integration-first-password", "integration-second-password"];
    const results = await Promise.allSettled(
      passwords.map((password) => auth.register("研究员", password)),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const winner = results.findIndex((result) => result.status === "fulfilled"),
      loser = winner === 0 ? 1 : 0;
    expect(await auth.verify("研究员", passwords[winner]!)).toMatchObject({
      username: "研究员",
    });
    expect(await auth.verify("研究员", passwords[loser]!)).toBeNull();
    expect(await auth.configured()).toBe(true);
  });
  it("requires authentication and rejects untrusted cross-origin writes", async () => {
    expect(
      (await app.inject({ method: "GET", url: "/api/research" })).statusCode,
    ).toBe(401);
    const cookie = await ownerCookie();
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/research",
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(200);
    const denied = await app.inject({
      method: "POST",
      url: "/api/research",
      headers: { cookie, origin: "https://untrusted.example" },
      payload: { question: "这个请求不应该建立研究任务" },
    });
    expect(denied.statusCode).toBe(403);
    expect(await repo.listTasks()).toHaveLength(0);
    const created = await app.inject({
      method: "POST",
      url: "/api/research",
      headers: { cookie, origin },
      payload: { question: "这个受信任请求应该建立一个研究任务" },
    });
    expect(created.statusCode).toBe(201);
    expect(enqueued).toEqual([created.json().task.id]);
  });
  it("rejects wrong passwords and invalidates the browser session on logout", async () => {
    const cookie = await ownerCookie();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/login",
          headers: { origin },
          payload: {
            username: "研究员",
            password: "integration-wrong-password",
          },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/logout",
          headers: { cookie, origin },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/research",
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(401);
  });
  it("returns 404 for missing research resources and exports", async () => {
    const cookie = await ownerCookie(),
      id = randomUUID();
    for (const path of [
      `/api/research/${id}`,
      `/api/research/${id}/evidence/${randomUUID()}`,
      `/api/research/${id}/export`,
      `/api/research/${id}/messages`,
    ]) {
      expect(
        (await app.inject({ method: "GET", url: path, headers: { cookie } }))
          .statusCode,
        path,
      ).toBe(404);
    }
  });
});
describe("GitHub Pages cross-origin access", () => {
  it.each([
    ["POST", "/api/research"],
    ["PUT", "/api/tool-settings"],
    ["PATCH", "/api/model-providers/provider-id"],
    ["DELETE", "/api/model-providers/provider-id"],
  ] as const)(
    "allows trusted %s preflights while retaining authentication",
    async (method, url) => {
      const trusted = await app.inject({
        method: "OPTIONS",
        url,
        headers: {
          origin: pagesOrigin,
          "access-control-request-method": method,
          "access-control-request-headers":
            "authorization,content-type,last-event-id",
        },
      });
      expect(trusted.statusCode).toBe(204);
      expect(trusted.headers["access-control-allow-origin"]).toBe(pagesOrigin);
      expect(
        trusted.headers["access-control-allow-methods"]?.split(/\s*,\s*/),
      ).toContain(method);
      expect(trusted.headers["access-control-allow-credentials"]).toBe("true");
      expect(trusted.headers["access-control-allow-headers"]).toContain(
        "authorization",
      );
      expect(trusted.headers["access-control-allow-headers"]).toContain(
        "last-event-id",
      );
      const unauthenticated = await app.inject({
        method,
        url,
        headers: { origin: pagesOrigin },
      });
      expect(unauthenticated.statusCode).toBe(401);
    },
  );
  it("rejects foreign origins for writes and their preflights before authentication", async () => {
    for (const untrusted of [
      "https://untrusted.example",
      `${pagesOrigin}.evil.example`,
      "null",
    ]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
        for (const preflight of [false, true]) {
          const denied = await app.inject({
            method: preflight ? "OPTIONS" : method,
            url: "/api/tool-settings",
            headers: {
              origin: untrusted,
              ...(preflight
                ? {
                    "access-control-request-method": method,
                    "access-control-request-headers":
                      "authorization,content-type",
                  }
                : {}),
            },
          });
          expect(denied.statusCode).toBe(403);
          expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
        }
      }
    }
  });
  it("uses bearer setup without cookies for protected research, export and logout", async () => {
    const setup = await app.inject({
      method: "POST",
      url: "/api/auth/setup",
      headers: { origin: pagesOrigin },
      payload: {
        username: "研究员",
        password: "integration-pages-password",
        transport: "bearer",
      },
    });
    expect(setup.statusCode).toBe(200);
    expect(setup.headers["set-cookie"]).toBeUndefined();
    expect(setup.headers["cache-control"]).toBe("no-store");
    const token: unknown = setup.json().token;
    expect(typeof token).toBe("string");
    const headers = { origin: pagesOrigin, authorization: `Bearer ${token}` };
    const session = await app.inject({
      method: "GET",
      url: "/api/session",
      headers,
    });
    expect(session.json()).toMatchObject({
      authenticated: true,
      setupRequired: false,
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/research",
      headers,
      payload: { question: "从 GitHub Pages 提交的真实 HTTP 研究请求" },
    });
    expect(created.statusCode).toBe(201);
    const taskId: string = created.json().task.id;
    expect(enqueued).toEqual([taskId]);
    const exported = await app.inject({
      method: "GET",
      url: `/api/research/${taskId}/export?format=json`,
      headers,
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["access-control-allow-origin"]).toBe(pagesOrigin);
    expect(exported.json().task.id).toBe(taskId);
    expect(
      (await app.inject({ method: "POST", url: "/api/auth/logout", headers }))
        .statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: "/api/research", headers }))
        .statusCode,
    ).toBe(401);
  });
  it("authenticates an existing owner without setting a third-party cookie", async () => {
    await ownerCookie();
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { origin: pagesOrigin },
      payload: {
        username: "研究员",
        password: "integration-password-only",
        transport: "bearer",
      },
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers["set-cookie"]).toBeUndefined();
    expect(login.headers["cache-control"]).toBe("no-store");
    const accepted = await app.inject({
      method: "GET",
      url: "/api/research",
      headers: {
        origin: pagesOrigin,
        authorization: `Bearer ${login.json().token}`,
      },
    });
    expect(accepted.statusCode).toBe(200);
    const denied = await app.inject({
      method: "GET",
      url: "/api/research",
      headers: {
        origin: "https://untrusted.example",
        authorization: `Bearer ${login.json().token}`,
      },
    });
    expect(denied.statusCode).toBe(403);
  });
  it("streams persisted events with the requesting origin and resumes after Last-Event-ID", async () => {
    const cookie = await ownerCookie();
    const issued = await app.inject({
      method: "POST",
      url: "/api/auth/token",
      headers: { origin, cookie },
    });
    const task = await newTask();
    const first = await repo.appendEvent(task.id, "test.pages.first", {
      value: 1,
    });
    await repo.appendEvent(task.id, "test.pages.second", { value: 2 });
    for (const requestOrigin of [pagesOrigin, origin]) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch(
          `${address}/api/research/${task.id}/events`,
          {
            signal: controller.signal,
            headers: {
              origin: requestOrigin,
              authorization: `Bearer ${issued.json().token}`,
              "last-event-id": first.id,
            },
          },
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("access-control-allow-origin")).toBe(
          requestOrigin,
        );
        expect(response.headers.get("content-type")).toContain(
          "text/event-stream",
        );
        expect(response.headers.get("vary")).toContain("Origin");
        const reader = response.body!.getReader();
        let text = "";
        while (!text.includes("test.pages.second")) {
          const next = await reader.read();
          if (next.done)
            throw new Error("Expected the persisted event before stream end");
          text += new TextDecoder().decode(next.value);
        }
        expect(text).not.toContain("test.pages.first");
        await reader.cancel();
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }
    }
  });
});

describe("MCP task authorization", () => {
  it("rejects invented tokens and valid tokens used against another task", async () => {
    const one = await newTask(),
      two = await newTask();
    for (const [id, token] of [
      [one.id, "invented-token"],
      [two.id, taskToken(testSecret, one.id)],
    ]) {
      const response = await app.inject({
        method: "POST",
        url: `/mcp/${id}`,
        headers: { authorization: `Bearer ${token}` },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expect(response.statusCode).toBe(401);
    }
  });
  it("preserves decimal-string amounts through MCP calculation and rejects unsafe JSON numbers", async () => {
    const task = await newTask();
    const evidence = makeEvidence(task.id);
    await repo.saveEntity("evidence", evidence);
    const client = new Client({ name: "integration-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`/mcp/${task.id}`, address),
      {
        requestInit: {
          headers: {
            authorization: `Bearer ${taskToken(testSecret, task.id)}`,
          },
        },
      },
    );
    try {
      await client.connect(transport);
      const args = {
        operation: "sum",
        evidenceIds: [evidence.id],
        unit: "USD",
      };
      const exact = await client.callTool({
        name: "calculate",
        arguments: { ...args, values: ["9007199254740993", "1"] },
      });
      expect(exact.isError).not.toBe(true);
      expect(JSON.stringify(exact)).toContain("9007199254740994");
      const invalid = await client.callTool({
        name: "calculate",
        arguments: { ...args, values: [Number.MAX_SAFE_INTEGER + 1, 1] },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid)).toContain("decimal strings");
      const events = (await repo.listEvents(task.id)).filter(
        (event) => event.type === "calculation",
      );
      expect(events).toHaveLength(1);
      expect(events[0]!.data).toMatchObject({
        values: ["9007199254740993", "1"],
        result: "9007199254740994",
      });
      await repo.updateTask(task.id, { status: "cancelled" });
      const cancelled = await client.callTool({
        name: "calculate",
        arguments: { ...args, values: ["1", "1"] },
      });
      expect(cancelled.isError).toBe(true);
      expect(
        (await repo.listEvents(task.id)).filter(
          (event) => event.type === "calculation",
        ),
      ).toHaveLength(1);
    } finally {
      await client.close();
    }
  }, 15000);
  it("uses the real MCP transport and prevents writes after cancellation", async () => {
    const task = await newTask("cancelled"),
      client = new Client({ name: "integration-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`/mcp/${task.id}`, address),
      {
        requestInit: {
          headers: {
            authorization: `Bearer ${taskToken(testSecret, task.id)}`,
          },
        },
      },
    );
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.some((tool) => tool.name === "criteria_freeze")).toBe(
        true,
      );
      const result = await client.callTool({
        name: "criteria_freeze",
        arguments: { criteria: defaultCriteria },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("任务已停止");
      expect((await repo.getBundle(task.id)).criteria).toHaveLength(0);
    } finally {
      await client.close();
    }
  }, 15000);
});
describe("research exports", () => {
  it("exports readable Markdown source links and lossless JSON research records", async () => {
    const cookie = await ownerCookie(),
      task = await newTask(),
      evidence = makeEvidence(task.id, { title: '测试标题，包含"引号"' });
    await repo.saveEntity("evidence", evidence);
    const markdown = `这是一段用于验证导出引用的研究说明，引用 ID 必须对应已经保存的原文。[evidence:${evidence.id}]`;
    await new ResearchService(repo).freezeCriteria(task.id, {
      criteria: defaultCriteria,
    });
    await new ResearchService(repo).saveReport(task.id, markdown);
    const md = await app.inject({
      method: "GET",
      url: `/api/research/${task.id}/export`,
      headers: { cookie },
    });
    expect(md.statusCode).toBe(200);
    const inlineTokens = new MarkdownIt()
      .parse(md.body, {})
      .flatMap((token) => token.children ?? []);
    const sourceLink = inlineTokens.findIndex(
      (token) =>
        token.type === "link_open" && token.attrGet("href") === evidence.url,
    );
    expect(sourceLink).toBeGreaterThanOrEqual(0);
    expect(inlineTokens[sourceLink + 1]?.content).toBe("[1]");
    expect(
      inlineTokens.some(
        (token) =>
          token.type === "text" && token.content.includes(evidence.title),
      ),
    ).toBe(true);
    expect(md.body).toContain("参考来源");
    expect(md.body).not.toContain(`[evidence:${evidence.id}]`);
    const json = await app.inject({
      method: "GET",
      url: `/api/research/${task.id}/export?format=json`,
      headers: { cookie },
    });
    expect(json.statusCode).toBe(200);
    const bundle = json.json<ResearchBundle>();
    expect(bundle.task.reportMarkdown).toBe(markdown);
    expect(bundle.task.reportMarkdown).toContain(`[evidence:${evidence.id}]`);
    expect(bundle.evidence).toEqual([evidence]);
    const csv = await app.inject({
      method: "GET",
      url: `/api/research/${task.id}/export?format=csv`,
      headers: { cookie },
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain('"测试标题，包含""引号"""');
  });
  it("exports untrusted titles as text rather than spreadsheet formulas", async () => {
    const cookie = await ownerCookie(),
      task = await newTask(),
      evidence = makeEvidence(task.id, { title: "=1+1" });
    await repo.saveEntity("evidence", evidence);
    const response = await app.inject({
      method: "GET",
      url: `/api/research/${task.id}/export?format=csv`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"\'=1+1"');
  });
});

describe("durable research collaboration HTTP", () => {
  it("accepts messages once, withdraws queued work and persists question answers once", async () => {
    const cookie = await ownerCookie();
    const created = await app.inject({
      method: "POST",
      url: "/api/research",
      headers: { cookie },
      payload: { question: "核查行业公开信息中的主要观点与分歧" },
    });
    const id = created.json().task.id as string;
    const base = `/api/research/${id}`;
    const clientId = randomUUID();
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({
        method: "POST",
        url: `${base}/messages`,
        headers: { cookie },
        payload: {
          id: clientId,
          message: "请一并核查公开数据的统计期间",
          priority: "queued",
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().message.id).toBe(clientId);
    }
    expect(enqueued).toHaveLength(2);
    const withdrawn = await app.inject({
      method: "PATCH",
      url: `${base}/messages/${clientId}`,
      headers: { cookie },
      payload: { status: "withdrawn" },
    });
    expect(withdrawn.json().message.status).toBe("withdrawn");
    const service = new ConversationService(repo);
    const run = await service.startRun(id, "clarification", []);
    const question = await service.ask(id, run.id, {
      title: "确认研究范围",
      reason: "统计地区会影响资料选取",
      questions: [
        {
          id: "region",
          prompt: "研究哪个地区？",
          options: [
            { label: "全球", description: "比较主要市场" },
            { label: "中国", description: "聚焦国内市场" },
          ],
        },
      ],
    });
    await service.finishRun(id, run.id, { status: "waiting_user" });
    const answer = { submissionId: randomUUID(), answers: { region: "全球" } };
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({
        method: "POST",
        url: `${base}/questions/${question.id}/answers`,
        headers: { cookie },
        payload: answer,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().question.answers.region).toBe("全球");
    }
    expect(enqueued).toHaveLength(3);
    const state = (
      await app.inject({
        method: "GET",
        url: `${base}/conversation`,
        headers: { cookie },
      })
    ).json();
    expect(state.mode).toBe("interactive");
    expect(state.pendingQuestionId).toBeNull();
    expect(
      state.messages.filter(
        (message: { id: string }) => message.id === clientId,
      ),
    ).toHaveLength(1);
  });
  it("requires approval of the latest edited plan, keeps delivery snapshots and links follow-up research", async () => {
    const cookie = await ownerCookie();
    const task = await newTask();
    const service = new ConversationService(repo);
    await service.acceptMessage(task.id, {
      id: randomUUID(),
      content: task.question,
      priority: "immediate",
    });
    const run = await service.startRun(task.id, "planning", []);
    const content = {
      title: "需求研究计划",
      objective: "判断公开资料是否支持需求变化",
      scope: "全球公开数据",
      steps: [
        {
          id: "sample",
          title: "采样主要观点",
          description: "检查独立机构发布的原始材料",
        },
      ],
      deliverables: ["带引用的研究报告"],
      constraints: ["保留统计口径差异"],
    };
    const plan = await service.proposePlan(task.id, run.id, content);
    await service.finishRun(task.id, run.id, { status: "waiting_user" });
    const base = `/api/research/${task.id}`;
    const edited = await app.inject({
      method: "PUT",
      url: `${base}/plans/${plan.id}`,
      headers: { cookie },
      payload: {
        version: plan.version,
        content: {
          ...content,
          constraints: ["保留统计口径差异", "逐项记录反证"],
        },
      },
    });
    expect(edited.statusCode).toBe(200);
    const latest = edited.json().plan;
    const stale = await app.inject({
      method: "POST",
      url: `${base}/plans/${plan.id}/approve`,
      headers: { cookie },
      payload: { version: plan.version },
    });
    expect(stale.statusCode).toBe(409);
    for (let i = 0; i < 2; i++) {
      const response = await app.inject({
        method: "POST",
        url: `${base}/plans/${latest.id}/approve`,
        headers: { cookie },
        payload: { version: latest.version },
      });
      expect(response.statusCode).toBe(200);
    }
    expect(enqueued).toEqual([task.id]);
    await repo.updateTask(task.id, {
      reportMarkdown: "# 研究报告\n\n已保存的阶段结果。",
    });
    const deliveryRun = await service.startRun(task.id, "research", []);
    const delivery = await service.deliver(task.id, deliveryRun.id, {
      kind: "report",
      title: "阶段报告",
      summary: "查看已有结果",
    });
    await repo.updateTask(task.id, { reportMarkdown: "# 更新后的研究报告" });
    const snapshot = await app.inject({
      method: "GET",
      url: `${base}/deliveries/${delivery.id}`,
      headers: { cookie },
    });
    expect(snapshot.json().contentMarkdown).toContain("已保存的阶段结果");
    const other = await newTask();
    const crossTask = await app.inject({
      method: "GET",
      url: `/api/research/${other.id}/deliveries/${delivery.id}`,
      headers: { cookie },
    });
    expect(crossTask.statusCode).toBe(404);
    const followed = await app.inject({
      method: "POST",
      url: `${base}/follow-up`,
      headers: { cookie },
      payload: { question: "将范围扩展到储能领域，重新检查需求共识" },
    });
    expect(followed.statusCode).toBe(201);
    expect(followed.json().task.parentTaskId).toBe(task.id);
    expect((await repo.getTask(task.id))!.reportMarkdown).toBe(
      "# 更新后的研究报告",
    );
  });
});

describe("MCP collaboration approval boundary", () => {
  it("allows a direct plan for complete requirements and still blocks research before approval", async () => {
    const task = await newTask();
    const conversation = new ConversationService(repo);
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: task.question,
      priority: "immediate",
    });
    await conversation.startRun(task.id, "clarification");
    const client = new Client({
      name: "direct-plan-integration",
      version: "1",
    });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`/mcp/${task.id}`, address), {
          requestInit: {
            headers: {
              authorization: `Bearer ${taskToken(testSecret, task.id)}`,
            },
          },
        }),
      );
      const result = await client.callTool({
        name: "present_plan",
        arguments: {
          title: "需求与库存研究",
          objective: "核查需求与库存变化",
          scope: "全球电池市场",
          steps: [
            {
              id: "inventory",
              title: "比较库存口径",
              description: "检查上市公司季报库存和出货量",
            },
          ],
          deliverables: ["需求研究报告"],
          constraints: ["使用公开披露"],
        },
      });
      expect(result.isError).not.toBe(true);
      expect(await conversation.state(task.id)).toMatchObject({
        stage: "awaiting_plan",
        questions: [],
      });
      const blocked = await client.callTool({
        name: "criteria_freeze",
        arguments: { criteria: defaultCriteria },
      });
      expect(blocked.isError).toBe(true);
      expect((await repo.getBundle(task.id)).criteria).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("returns persistent questions and plans through MCP while blocking unapproved research", async () => {
    const task = await newTask();
    const conversation = new ConversationService(repo);
    const message = (
      await conversation.acceptMessage(task.id, {
        id: randomUUID(),
        content: task.question,
        priority: "immediate",
      })
    ).message;
    const run = await conversation.startRun(task.id, "clarification", [
      message.id,
    ]);
    const client = new Client({
      name: "collaboration-integration",
      version: "1",
    });
    const transport = new StreamableHTTPClientTransport(
      new URL(`/mcp/${task.id}`, address),
      {
        requestInit: {
          headers: {
            authorization: `Bearer ${taskToken(testSecret, task.id)}`,
          },
        },
      },
    );
    try {
      await client.connect(transport);
      const source = await client.callTool({
        name: "source_fetch",
        arguments: {
          url: "https://www.iea.org/reports/global-ev-outlook-2025",
          directed: false,
        },
      });
      expect(source.isError).toBe(true);
      expect(JSON.stringify(source)).toContain(
        "请先完成问题回答并确认研究计划",
      );
      const criteria = await client.callTool({
        name: "criteria_freeze",
        arguments: { criteria: defaultCriteria },
      });
      expect(criteria.isError).toBe(true);
      expect(JSON.stringify(criteria)).toContain(
        "请先完成问题回答并确认研究计划",
      );
      expect((await repo.getBundle(task.id)).evidence).toHaveLength(0);
      expect((await repo.getBundle(task.id)).criteria).toHaveLength(0);
      const asked = await client.callTool({
        name: "ask_user",
        arguments: {
          title: "确认范围",
          reason: "用于确定资料范围",
          questions: [
            {
              id: "scope",
              prompt: "选择研究地区",
              options: [
                { label: "全球", description: "跨地区比较" },
                { label: "中国", description: "国内统计" },
              ],
            },
          ],
        },
      });
      expect(asked.isError).not.toBe(true);
      const question = (await conversation.state(task.id)).questions[0]!;
      expect(question.status).toBe("pending");
      await conversation.finishRun(task.id, run.id, { status: "waiting_user" });
      await conversation.answer(task.id, question.id, {
        submissionId: randomUUID(),
        answers: { scope: "全球" },
      });
      await conversation.startRun(task.id, "planning");
      await repo.updateTask(task.id, { status: "running" });
      const planned = await client.callTool({
        name: "present_plan",
        arguments: {
          title: "公开资料研究",
          objective: "核查统计口径",
          scope: "全球",
          steps: [
            {
              id: "sources",
              title: "读取原始资料",
              description: "检查来源日期与适用范围",
            },
          ],
          deliverables: ["研究报告"],
          constraints: ["尊重信息截止时间"],
        },
      });
      expect(planned.isError).not.toBe(true);
      expect((await conversation.state(task.id)).stage).toBe("awaiting_plan");
      expect((await repo.getBundle(task.id)).evidence).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});

describe("independent accounts in the shared workspace", () => {
  it("normalizes usernames, prevents duplicate registration, and isolates research", async () => {
    const first = await ownerCookie();
    const task = await newTask();
    const registered = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      headers: { origin: pagesOrigin },
      remoteAddress: "127.1.0.1",
      payload: {
        username: "Ａlice",
        password: "second-user-password",
        transport: "bearer",
      },
    });
    expect(registered.statusCode).toBe(200);
    expect(registered.json().user.username).toBe("Alice");
    const second = {
      origin: pagesOrigin,
      authorization: `Bearer ${registered.json().token}`,
    };
    expect(
      (await app.inject({ url: "/api/research", headers: second })).json()
        .tasks,
    ).toEqual([]);
    expect(
      (
        await app.inject({
          url: `/api/research/${task.id}`,
          headers: second,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/register",
          remoteAddress: "127.1.0.2",
          payload: { username: "alice", password: "duplicate-password" },
        })
      ).statusCode,
    ).toBe(409);
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      remoteAddress: "127.1.0.3",
      payload: {
        username: "ALICE",
        password: "second-user-password",
        transport: "bearer",
      },
    });
    expect(login.json().user.id).toBe(registered.json().user.id);
    await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: second,
    });
    expect(
      (await app.inject({ url: "/api/research", headers: second })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ url: "/api/research", headers: { cookie: first } }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/login",
          remoteAddress: "127.1.0.4",
          payload: { password: "second-user-password" },
        })
      ).statusCode,
    ).toBe(400);
  });
  it("migrates the original password and live sessions, and claims the username once", async () => {
    try {
      const auth = new Auth(repo);
      await auth.register("temporary", "original-owner-password");
      const {
        rows: [old],
      } = await repo.pool.query(
        "SELECT password_salt, password_hash FROM app_users LIMIT 1",
      );
      const token = "original-session-token";
      const sessionHash = createHash("sha256").update(token).digest("hex");
      // Recreate the pre-account schema without guessing generated constraint names.
      // CASCADE removes only the dependent foreign-key constraints and indexes.
      await repo.pool.query(
        "ALTER TABLE app_sessions DROP COLUMN user_id CASCADE; ALTER TABLE research_tasks DROP COLUMN owner_id CASCADE; DROP TABLE app_users CASCADE",
      );
      await repo.pool.query(
        "INSERT INTO app_settings(key,value) VALUES ('owner',$1)",
        [JSON.stringify({ salt: old.password_salt, hash: old.password_hash })],
      );
      await repo.pool.query(
        "INSERT INTO app_sessions(hash,expires_at) VALUES ($1,now()+interval '1 day')",
        [sessionHash],
      );
      // Run the exact additive migration against the old schema, including an existing session.
      await repo.pool.query(
        await readFile(
          new URL("../src/db/migrations/0001_accounts.sql", import.meta.url),
          "utf8",
        ),
      );
      const headers = { cookie: `consensus_session=${token}` };
      const before = (
        await app.inject({ url: "/api/session", headers })
      ).json();
      expect(before).toMatchObject({
        authenticated: true,
        legacyAvailable: true,
        user: { username: null, legacy: true },
      });
      const wrong = await app.inject({
        method: "POST",
        url: "/api/auth/claim",
        remoteAddress: "127.2.0.1",
        payload: { username: "原研究员", password: "wrong-owner-password" },
      });
      expect(wrong.statusCode).toBe(401);
      const claims = await Promise.all(
        ["原研究员", "另一名称"].map((username, index) =>
          app.inject({
            method: "POST",
            url: "/api/auth/claim",
            remoteAddress: `127.2.0.${index + 2}`,
            payload: { username, password: "original-owner-password" },
          }),
        ),
      );
      expect(
        claims.filter((response) => response.statusCode === 200),
      ).toHaveLength(1);
      const after = (await app.inject({ url: "/api/session", headers })).json();
      expect(after.authenticated).toBe(true);
      expect(after.user.id).toBe(before.user.id);
      expect(after.legacyAvailable).toBe(false);
      expect(
        await auth.verify(after.user.username, "original-owner-password"),
      ).toMatchObject({ id: before.user.id });
    } finally {
      // The legacy-schema test must restore later migrations for subsequent tests.
      for (const file of [
        "0002_multitenancy.sql",
        "0003_model_configuration.sql",
      ]) {
        await repo.pool.query(
          await readFile(
            new URL("../src/db/migrations/" + file, import.meta.url),
            "utf8",
          ),
        );
      }
    }
  });
});

describe("research title metadata", () => {
  it("generates a title without changing research state, plans, deliveries, or review inputs", async () => {
    const task = await repo.createTask(
      { question: "研究电动汽车销量和动力电池需求的关系", language: "zh" },
      { interactionMode: "interactive" },
    );
    const before = await repo.getBundle(task.id);
    const conversation = await new ConversationService(repo).state(task.id);
    const service = new TitleService(
      repo,
      testUrl.toString(),
      async () => "动力电池需求与电动车销量关系",
    );
    await service.process(task.id);
    const after = await repo.getBundle(task.id);
    expect(after.task).toMatchObject({
      title: "动力电池需求与电动车销量关系",
      titleSource: "automatic",
      titleStatus: "ready",
    });
    expect({
      ...after.task,
      title: before.task.title,
      titleStatus: before.task.titleStatus,
    }).toEqual(before.task);
    expect(contextHash(after)).toBe(contextHash(before));
    expect(await new ConversationService(repo).state(task.id)).toEqual(
      conversation,
    );
    expect(enqueued).toHaveLength(0);
  });
  it("repairs legacy defaults, records their originals, and preserves existing manual names", async () => {
    const legacy = await repo.createTask(
      { question: "研究一下具身智能行业", language: "zh" },
      { status: "waiting_user" },
    );
    const manual = await repo.createTask({
      question: "用户指定名称的历史研究问题",
      title: "已有人工标题",
      language: "zh",
    });
    await repo.pool.query(
      "UPDATE research_tasks SET payload = payload - 'titleSource' - 'titleStatus' WHERE id=ANY($1::uuid[])",
      [[legacy.id, manual.id]],
    );
    await repo.pool.query(
      "UPDATE research_tasks SET payload=jsonb_set(payload,'{title}',to_jsonb(payload->>'question')) WHERE id=$1",
      [legacy.id],
    );
    const service = new TitleService(
      repo,
      testUrl.toString(),
      async () => "具身智能产业格局与发展路径",
    );
    const enqueue = vi.spyOn(service, "enqueue").mockResolvedValue();
    await service.recover();
    expect(enqueue).toHaveBeenCalledWith(legacy.id);
    await service.process(legacy.id);
    await service.process(manual.id);
    expect(await repo.getTask(legacy.id)).toMatchObject({
      title: "具身智能产业格局与发展路径",
      originalTitle: legacy.question,
      status: "waiting_user",
      revision: 0,
    });
    expect(await repo.getTask(manual.id)).toMatchObject({
      title: "已有人工标题",
      titleSource: "manual",
    });
  });
  it("keeps explicit names and protects a manual name chosen during generation", async () => {
    const manual = await repo.createTask({
      question: "用户指定名称的研究问题",
      title: "指定名称",
      language: "zh",
    });
    let calls = 0;
    const service = new TitleService(repo, testUrl.toString(), async (task) => {
      calls++;
      await repo.updateTask(task.id, {
        title: "用户后来命名",
        titleSource: "manual",
        titleStatus: "ready",
      });
      return "模型生成名称";
    });
    await service.process(manual.id);
    expect(calls).toBe(0);
    const automatic = await repo.createTask({
      question: "自动名称研究问题",
      language: "zh",
    });
    await service.process(automatic.id);
    expect((await repo.getTask(automatic.id))?.title).toBe("用户后来命名");
  });
  it("bounds failed work to title metadata and can retry without starting research", async () => {
    const task = await repo.createTask(
      { question: "标题生成失败场景研究", language: "zh" },
      { status: "waiting_user" },
    );
    const before = await repo.getBundle(task.id);
    const failing = new TitleService(repo, testUrl.toString(), async () => {
      throw new Error("provider unavailable");
    });
    await expect(failing.process(task.id)).rejects.toThrow(
      "provider unavailable",
    );
    const failed = await repo.getBundle(task.id);
    expect(failed.task).toMatchObject({
      status: "waiting_user",
      titleStatus: "failed",
      error: null,
    });
    expect(contextHash(failed)).toBe(contextHash(before));
    await new TitleService(
      repo,
      testUrl.toString(),
      async () => "标题任务恢复验证",
    ).process(task.id);
    expect((await repo.getTask(task.id))?.titleStatus).toBe("ready");
    expect(enqueued).toHaveLength(0);
  });
});
