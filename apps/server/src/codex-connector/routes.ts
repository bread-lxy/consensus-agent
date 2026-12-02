import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  type CodexConnectorBroker,
  ConnectorError,
  type ConnectorIdentity,
} from "./broker.js";
import { MAX_CONNECTOR_MESSAGE_BYTES } from "./protocol.js";

export async function registerCodexConnectorRoutes(
  app: FastifyInstance,
  broker: CodexConnectorBroker,
  currentAccount: (request: FastifyRequest) => Promise<{ id: string }>,
) {
  await app.register(websocket, {
    options: {
      maxPayload: MAX_CONNECTOR_MESSAGE_BYTES,
      perMessageDeflate: false,
    },
  });
  const identities = new WeakMap<FastifyRequest, ConnectorIdentity>();
  const noBrowser = (request: FastifyRequest) => {
    if (request.headers.origin !== undefined)
      throw new ConnectorError(
        "连接器端点只接受本机服务连接。",
        "CONNECTOR_BROWSER_FORBIDDEN",
        403,
      );
  };
  app.get("/api/codex-connector", async (request) =>
    broker.status((await currentAccount(request)).id),
  );
  app.post(
    "/api/codex-connector/pairing",
    { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return broker.createPairing((await currentAccount(request)).id);
    },
  );
  app.delete("/api/codex-connector/:id", async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    return broker.revoke((await currentAccount(request)).id, id);
  });
  app.post(
    "/codex-connector/pair",
    { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
    async (request, reply) => {
      noBrowser(request);
      const { code, name } = z
        .object({
          code: z.string().min(20).max(100),
          name: z.string().trim().min(1).max(100).optional(),
        })
        .strict()
        .parse(request.body);
      reply.header("Cache-Control", "no-store");
      return broker.pair(code, name);
    },
  );
  app.get(
    "/codex-connector/socket",
    {
      websocket: true,
      preValidation: async (request) => {
        noBrowser(request);
        const authorization = request.headers.authorization;
        const token = authorization?.startsWith("Bearer ")
          ? authorization.slice(7)
          : undefined;
        identities.set(request, await broker.authenticate(token));
      },
    },
    (socket, request) => {
      const identity = identities.get(request);
      if (!identity) {
        socket.close(1008, "Unauthorized");
        return;
      }
      broker.attach(identity, socket);
    },
  );
  app.addHook("onClose", async () => broker.close());
}
