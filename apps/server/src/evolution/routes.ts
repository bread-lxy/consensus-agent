import { EvolutionStartInput } from "@consensus/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { EvolutionService } from "./service.js";

const params = z.object({ id: z.string().uuid() });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export function registerEvolutionRoutes(
  app: FastifyInstance,
  service: EvolutionService | undefined,
  account: (request: FastifyRequest) => Promise<{ id: string }>,
) {
  const requireService = () => {
    if (!service)
      throw Object.assign(new Error("当前工作区暂时无法执行自进化实验。"), {
        statusCode: 503,
      });
    return service;
  };
  app.get("/api/evolution", async (request) => {
    const owner = await account(request);
    if (!service)
      return {
        available: false,
        message: "当前工作区暂时无法执行自进化实验。",
        activeRevisionId: null,
        revisions: [],
        runs: [],
        experiences: [],
      };
    return service.overview(owner.id);
  });
  app.post("/api/evolution/runs", async (request) => {
    const owner = await account(request);
    return requireService().start(
      owner.id,
      EvolutionStartInput.parse(request.body),
    );
  });
  app.post(
    "/api/evolution/diagnostics",
    {
      config: {
        rateLimit: {
          max: 2,
          timeWindow: "5 minutes",
          keyGenerator: async (request: FastifyRequest) =>
            (await account(request)).id,
        },
      },
    },
    async (request) => {
      await account(request);
      return requireService().checkRuntime();
    },
  );
  app.get("/api/evolution/runs/:id", async (request) => {
    const owner = await account(request);
    return requireService().get(owner.id, params.parse(request.params).id);
  });
  for (const action of ["pause", "resume", "cancel", "confirm"] as const)
    app.post("/api/evolution/runs/:id/" + action, async (request) => {
      const owner = await account(request);
      return requireService().control(
        owner.id,
        params.parse(request.params).id,
        action,
      );
    });
  app.post("/api/evolution/revisions/:id/approve", async (request) => {
    const owner = await account(request);
    const input = z
      .object({ runId: z.string().uuid(), contentHash: hash })
      .strict()
      .parse(request.body);
    return requireService().approve(
      owner.id,
      params.parse(request.params).id,
      input,
    );
  });
  app.post("/api/evolution/revisions/:id/activate", async (request) => {
    const owner = await account(request);
    const { contentHash } = z
      .object({ contentHash: hash })
      .strict()
      .parse(request.body);
    return requireService().activate(
      owner.id,
      params.parse(request.params).id,
      contentHash,
    );
  });
  app.post("/api/evolution/rollback", async (request) => {
    const owner = await account(request);
    const { revisionId, contentHash } = z
      .object({ revisionId: z.string().uuid(), contentHash: hash })
      .strict()
      .parse(request.body);
    return requireService().rollback(owner.id, revisionId, contentHash);
  });
}
