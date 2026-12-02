import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { registerEvolutionRoutes } from "../src/evolution/routes.js";
import type { EvolutionService } from "../src/evolution/service.js";

const ownerId = "10000000-0000-4000-8000-000000000001";
const otherId = "10000000-0000-4000-8000-000000000002";
const runId = "10000000-0000-4000-8000-000000000003";
const revisionId = "10000000-0000-4000-8000-000000000004";
const contentHash = "a".repeat(64);
const input = {
  objective: "验证账户演化路由的权限与输入校验",
  mode: "recursive",
  budget: {
    maxGenerations: 2,
    candidatesPerGeneration: 1,
    maxModelRequests: 200,
    maxTokens: 2000000,
    maxToolCalls: 300,
    maxWallTimeMinutes: 120,
    maxRevisions: 3,
  },
};
const servers: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

it("limits diagnostics per authenticated account behind a shared proxy", async () => {
  const app = Fastify({ logger: false });
  servers.push(app);
  await app.register(rateLimit);
  const checkRuntime = vi.fn().mockResolvedValue({ modelRequests: 0 });
  registerEvolutionRoutes(
    app,
    { checkRuntime } as unknown as EvolutionService,
    async (request) => {
      const owner = request.headers["test-account"];
      if (owner !== ownerId && owner !== otherId)
        throw Object.assign(new Error("Authentication required"), {
          statusCode: 401,
        });
      return { id: owner };
    },
  );
  const check = (owner?: string) =>
    app.inject({
      method: "POST",
      url: "/api/evolution/diagnostics",
      headers: owner ? { "test-account": owner } : {},
    });
  expect((await check()).statusCode).toBe(401);
  expect((await check(ownerId)).statusCode).toBe(200);
  expect((await check(ownerId)).statusCode).toBe(200);
  expect((await check(ownerId)).statusCode).toBe(429);
  expect((await check(otherId)).statusCode).toBe(200);
  expect((await check()).statusCode).toBe(401);
  expect(checkRuntime).toHaveBeenCalledTimes(3);
});

function fixture(
  options: { configured?: boolean; authenticated?: boolean } = {},
) {
  const app = Fastify({ logger: false });
  servers.push(app);
  // The application maps schema errors to 400. This harness isolates routing
  // from persistence, worker execution, and paid provider calls.
  app.setErrorHandler((error, _request, reply) => {
    const status =
      error instanceof ZodError
        ? 400
        : ((error as { statusCode?: number }).statusCode ?? 500);
    return reply.code(status).send({
      error: error instanceof Error ? error.message : "Request failed",
    });
  });
  const account = vi.fn(async (_request: FastifyRequest) => {
    if (options.authenticated === false)
      throw Object.assign(new Error("Authentication required"), {
        statusCode: 401,
      });
    return { id: ownerId };
  });
  const service = {
    overview: vi.fn().mockResolvedValue({
      available: true,
      message: "Route fixture",
      activeRevisionId: null,
      revisions: [],
      runs: [],
      experiences: [],
    }),
    start: vi.fn().mockResolvedValue({ receipt: "start" }),
    get: vi.fn().mockResolvedValue({ receipt: "get" }),
    control: vi.fn().mockResolvedValue({ receipt: "control" }),
    approve: vi.fn().mockResolvedValue({ receipt: "approve" }),
    activate: vi.fn().mockResolvedValue({ receipt: "activate" }),
    rollback: vi.fn().mockResolvedValue({ receipt: "rollback" }),
    checkRuntime: vi.fn().mockResolvedValue({ modelRequests: 0 }),
  };
  // Only service boundary calls are exercised; no Agent results are fabricated.
  registerEvolutionRoutes(
    app,
    options.configured === false
      ? undefined
      : (service as unknown as EvolutionService),
    account,
  );
  return { app, service, account };
}

type Operation = {
  name: string;
  method: "GET" | "POST";
  url: string;
  payload?: object;
  serviceMethod:
    | "overview"
    | "start"
    | "get"
    | "control"
    | "approve"
    | "activate"
    | "rollback"
    | "checkRuntime";
  expected: unknown[];
};
const operations: Operation[] = [
  {
    name: "diagnostics",
    method: "POST",
    url: "/api/evolution/diagnostics",
    serviceMethod: "checkRuntime",
    expected: [],
  },
  {
    name: "overview",
    method: "GET",
    url: "/api/evolution",
    serviceMethod: "overview",
    expected: [ownerId],
  },
  {
    name: "start",
    method: "POST",
    url: "/api/evolution/runs",
    payload: input,
    serviceMethod: "start",
    expected: [ownerId, input],
  },
  {
    name: "get",
    method: "GET",
    url: `/api/evolution/runs/${runId}`,
    serviceMethod: "get",
    expected: [ownerId, runId],
  },
  ...(["pause", "resume", "cancel", "confirm"] as const).map((action) => ({
    name: action,
    method: "POST" as const,
    url: `/api/evolution/runs/${runId}/${action}`,
    serviceMethod: "control" as const,
    expected: [ownerId, runId, action],
  })),
  {
    name: "approve",
    method: "POST",
    url: `/api/evolution/revisions/${revisionId}/approve`,
    payload: { runId, contentHash },
    serviceMethod: "approve",
    expected: [ownerId, revisionId, { runId, contentHash }],
  },
  {
    name: "activate",
    method: "POST",
    url: `/api/evolution/revisions/${revisionId}/activate`,
    payload: { contentHash },
    serviceMethod: "activate",
    expected: [ownerId, revisionId, contentHash],
  },
  {
    name: "rollback",
    method: "POST",
    url: "/api/evolution/rollback",
    payload: { revisionId, contentHash },
    serviceMethod: "rollback",
    expected: [ownerId, revisionId, contentHash],
  },
];

describe("evolution HTTP routes", () => {
  it.each(operations)(
    "passes the authenticated owner to $name",
    async (operation) => {
      const { app, account, service } = fixture();
      const response = await app.inject({
        method: operation.method,
        url: `${operation.url}?ownerId=${otherId}`,
        headers: { "x-owner-id": otherId },
        payload: operation.payload,
      });
      expect(response.statusCode).toBe(200);
      expect(account).toHaveBeenCalledOnce();
      expect(service[operation.serviceMethod]).toHaveBeenCalledExactlyOnceWith(
        ...operation.expected,
      );
      expect(account.mock.invocationCallOrder[0]).toBeLessThan(
        service[operation.serviceMethod].mock.invocationCallOrder[0] ?? 0,
      );
    },
  );

  it.each(operations)(
    "authenticates $name before route-level validation or service access",
    async (operation) => {
      const { app, service, account } = fixture({
        authenticated: false,
        configured: false,
      });
      const response = await app.inject({
        method: operation.method,
        url: operation.url
          .replace(runId, "invalid-run")
          .replace(revisionId, "invalid-revision"),
        ...(operation.method === "POST"
          ? { payload: { ownerId: otherId, invalid: true } }
          : {}),
      });
      expect(response.statusCode).toBe(401);
      expect(account).toHaveBeenCalledOnce();
      for (const method of Object.values(service))
        expect(method).not.toHaveBeenCalled();
    },
  );

  it("returns an authenticated unavailable overview without inventing records", async () => {
    const { app, account } = fixture({ configured: false });
    const response = await app.inject({ method: "GET", url: "/api/evolution" });
    expect(response.statusCode).toBe(200);
    expect(account).toHaveBeenCalledOnce();
    expect(response.json()).toMatchObject({
      available: false,
      activeRevisionId: null,
      revisions: [],
      runs: [],
      experiences: [],
    });
  });

  it.each(operations.filter((operation) => operation.name !== "overview"))(
    "returns 503 for unavailable $name",
    async (operation) => {
      const { app, account } = fixture({ configured: false });
      const response = await app.inject({
        method: operation.method,
        url: operation.url,
        payload: operation.payload,
      });
      expect(response.statusCode).toBe(503);
      expect(account).toHaveBeenCalledOnce();
    },
  );

  it.each([
    {
      name: "missing objective",
      url: "/api/evolution/runs",
      payload: { budget: input.budget },
    },
    {
      name: "unknown owner field",
      url: "/api/evolution/runs",
      payload: { ...input, ownerId: otherId },
    },
    {
      name: "negative request limit",
      url: "/api/evolution/runs",
      payload: { ...input, budget: { ...input.budget, maxModelRequests: -1 } },
    },
    {
      name: "fractional generation count",
      url: "/api/evolution/runs",
      payload: { ...input, budget: { ...input.budget, maxGenerations: 1.5 } },
    },
    {
      name: "invalid run identifier",
      url: "/api/evolution/runs/invalid-id/pause",
      payload: {},
    },
    {
      name: "invalid revision identifier",
      url: "/api/evolution/revisions/invalid-id/activate",
      payload: { contentHash },
    },
    {
      name: "invalid approval run",
      url: `/api/evolution/revisions/${revisionId}/approve`,
      payload: { runId: "other", contentHash },
    },
    {
      name: "short content fingerprint",
      url: `/api/evolution/revisions/${revisionId}/activate`,
      payload: { contentHash: "abc" },
    },
    {
      name: "approval with injected owner",
      url: `/api/evolution/revisions/${revisionId}/approve`,
      payload: { runId, contentHash, ownerId: otherId },
    },
    {
      name: "rollback without fingerprint",
      url: "/api/evolution/rollback",
      payload: { revisionId },
    },
    {
      name: "unexpected activation parameter",
      url: `/api/evolution/revisions/${revisionId}/activate`,
      payload: { contentHash, approved: true },
    },
  ])(
    "rejects $name before mutating service state",
    async ({ url, payload }) => {
      const { app, account, service } = fixture();
      const response = await app.inject({ method: "POST", url, payload });
      expect(response.statusCode).toBe(400);
      expect(account).toHaveBeenCalledOnce();
      for (const method of Object.values(service))
        expect(method).not.toHaveBeenCalled();
    },
  );

  it("rejects malformed JSON at the HTTP parser without invoking the service", async () => {
    const { app, service } = fixture();
    const response = await app.inject({
      method: "POST",
      url: "/api/evolution/runs",
      headers: { "content-type": "application/json" },
      payload: '{"objective":',
    });
    expect(response.statusCode).toBe(400);
    for (const method of Object.values(service))
      expect(method).not.toHaveBeenCalled();
  });

  it("preserves a service rejection rather than returning a success receipt", async () => {
    const { app, service } = fixture();
    service.activate.mockRejectedValue(
      Object.assign(new Error("当前版本已变化"), { statusCode: 409 }),
    );
    const response = await app.inject({
      method: "POST",
      url: `/api/evolution/revisions/${revisionId}/activate`,
      payload: { contentHash },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: "当前版本已变化" });
  });
});
