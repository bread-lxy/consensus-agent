import { z } from "zod";

export const CONNECTOR_PROTOCOL_VERSION = 1;
export const MAX_CONNECTOR_MESSAGE_BYTES = 2 * 1024 * 1024;
const identifier = z.string().uuid();
const modelId = z.string().trim().min(1).max(200);
const object = z.record(z.unknown());

export const ConnectorRuntimeStatus = z
  .object({
    connected: z.boolean().optional(),
    modelReady: z.boolean().optional(),
    ready: z.boolean(),
    authenticated: z.boolean(),
    model: z.string().max(200).nullable(),
    version: z.string().max(1000).nullable(),
    message: z.string().max(2000),
  })
  .strict();
export const ConnectorModel = z
  .object({
    id: modelId,
    displayName: z.string().max(200).optional(),
  })
  .strict();

export const RuntimeConfiguration = z
  .object({
    taskId: identifier,
    model: modelId,
    mcp: z
      .object({
        url: z
          .string()
          .url()
          .refine((value) => {
            const url = new URL(value);
            return (
              url.protocol === "https:" &&
              !url.username &&
              !url.password &&
              !url.search &&
              !url.hash
            );
          }, "The paired research service must use HTTPS"),
        bearerToken: z.string().min(20).max(1024),
        roleTokens: z
          .object({
            investigator: z.string().min(20).max(1024).optional(),
            writer: z.string().min(20).max(1024).optional(),
            reviewer: z.string().min(20).max(1024).optional(),
          })
          .strict()
          .optional(),
        toolNames: z.array(z.string().min(1).max(100)).max(100).optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if (new URL(value.mcp.url).pathname !== `/mcp/${value.taskId}`)
      context.addIssue({
        code: "custom",
        path: ["mcp", "url"],
        message: "MCP must address the assigned research task",
      });
  });
export type RuntimeConfiguration = z.infer<typeof RuntimeConfiguration>;

export const ConnectorThreadOptions = z
  .object({
    instructions: z.string().max(300_000).optional(),
    review: z.boolean().optional(),
    planning: z.boolean().optional(),
    metadata: z.boolean().optional(),
  })
  .strict();
const prompt = z
  .object({
    prompt: z.string().max(1_000_000),
    outputSchema: object.optional(),
  })
  .strict();
const envelope = {
  type: z.literal("request"),
  id: identifier,
  runtimeId: identifier,
};
export const ConnectorRequest = z.discriminatedUnion("method", [
  z
    .object({
      ...envelope,
      method: z.literal("create"),
      params: RuntimeConfiguration,
    })
    .strict(),
  ...(["start", "status", "models", "stop"] as const).map((method) =>
    z
      .object({
        ...envelope,
        method: z.literal(method),
        params: z.object({}).strict(),
      })
      .strict(),
  ),
  z
    .object({
      ...envelope,
      method: z.literal("startThread"),
      params: z.object({ options: ConnectorThreadOptions }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelope,
      method: z.literal("resumeThread"),
      params: z
        .object({
          threadId: z.string().min(1).max(200),
          options: ConnectorThreadOptions,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...envelope,
      method: z.literal("runTurn"),
      params: prompt.extend({ threadId: z.string().min(1).max(200) }),
    })
    .strict(),
  z
    .object({ ...envelope, method: z.literal("review"), params: prompt })
    .strict(),
  z
    .object({
      ...envelope,
      method: z.literal("interrupt"),
      params: z
        .object({
          threadId: z.string().min(1).max(200).optional(),
          turnId: z.string().min(1).max(200).optional(),
          requestId: identifier.optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type ConnectorRequest = z.infer<typeof ConnectorRequest>;
export type ConnectorMethod = ConnectorRequest["method"];

export const ConnectorEvent = z
  .object({
    method: z.string().min(1).max(200),
    params: z.unknown().optional(),
    threadId: z.string().max(200).optional(),
    turnId: z.string().max(200).optional(),
  })
  .strict();
export const ConnectorClientMessage = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("hello"),
        protocolVersion: z.literal(CONNECTOR_PROTOCOL_VERSION),
        deviceName: z.string().trim().min(1).max(100),
        status: ConnectorRuntimeStatus,
        models: z.array(ConnectorModel).max(300),
      })
      .strict(),
    z
      .object({
        type: z.literal("response"),
        id: identifier,
        ok: z.boolean(),
        result: z.unknown().optional(),
        error: z
          .object({
            message: z.string().max(16_384),
            code: z.string().max(200).optional(),
            details: z.unknown().optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("event"),
        runtimeId: identifier,
        requestId: identifier.optional(),
        sequence: z.number().int().positive().safe(),
        event: ConnectorEvent,
      })
      .strict(),
  ])
  .superRefine((message, context) => {
    if (message.type === "response" && !message.ok && !message.error)
      context.addIssue({
        code: "custom",
        message: "Failed responses require an error",
      });
  });
export type ConnectorClientMessage = z.infer<typeof ConnectorClientMessage>;

export const RuntimeThreadResult = z.object({
  threadId: z.string().min(1).max(200),
  model: z.string().nullable(),
  modelProvider: z.string().nullable().optional(),
});
export const RuntimeTurnResult = z.object({
  threadId: z.string().min(1).max(200),
  turnId: z.string().min(1).max(200),
  status: z.enum(["completed", "interrupted"]),
  text: z.string(),
  output: z.unknown().optional(),
});
