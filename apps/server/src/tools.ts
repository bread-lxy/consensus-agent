import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  AskUserInput,
  DeliveryInput,
  Evidence,
  type Evidence as EvidenceType,
  PlanContent,
} from "@consensus/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isValid, parse } from "date-fns";
import { Decimal } from "decimal.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ConversationService } from "./conversation.js";
import type { Repository } from "./db/repository.js";
import {
  claimInputSchema,
  consensusInputSchema,
  hypothesisInputSchema,
  hypothesisResolutionInputSchema,
  normalizeQuote,
  ResearchService,
  taskCriteriaInputSchema,
} from "./domain/index.js";
import { fetchSource } from "./sources/index.js";

const FinancialDecimal = Decimal.clone({ precision: 40 });
const financialValue = z.union([
  z
    .number()
    .finite()
    .refine(
      (value) => Math.abs(value) <= Number.MAX_SAFE_INTEGER,
      "Large amounts must use decimal strings",
    ),
  z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((value) => {
      try {
        return new FinancialDecimal(value).isFinite();
      } catch {
        return false;
      }
    }, "Invalid decimal value"),
]);

export function taskToken(secret: string, taskId: string) {
  return createHmac("sha256", secret).update(taskId).digest("base64url");
}
function authorized(actual: string | undefined, expected: string) {
  if (!actual?.startsWith("Bearer ")) return false;
  const a = Buffer.from(actual.slice(7)),
    b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
const result = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});
export function createMcpHandler(
  repo: Repository,
  options: {
    secret: string;
    dataDir: string;
    signalFor: (id: string) => AbortSignal | undefined;
  },
) {
  return async (rawRequest: unknown, rawReply: unknown) => {
    const request = rawRequest as FastifyRequest;
    const reply = rawReply as FastifyReply;
    const parsed = z
      .object({ taskId: z.string().uuid() })
      .safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid task" });
    const { taskId } = parsed.data;
    if (
      !authorized(
        request.headers.authorization,
        taskToken(options.secret, taskId),
      )
    )
      return reply.code(401).send({ error: "Unauthorized" });
    const task = await repo.getTask(taskId);
    if (!task) return reply.code(404).send({ error: "Task not found" });
    if (request.method !== "POST")
      return reply.code(405).send({ error: "Use POST" });
    const service = new ResearchService(repo);
    const conversation = new ConversationService(repo);
    const executionSignal = options.signalFor(taskId);
    const running = async () => {
      executionSignal?.throwIfAborted();
      const current = await repo.getTask(taskId);
      if (current?.status !== "running")
        throw new Error("任务已停止，不能继续写入研究数据");
    };
    const guard = async () => {
      await running();
      const state = await conversation.state(taskId);
      if (
        state.mode === "interactive" &&
        state.stage !== "research" &&
        !(await repo.getSetting("evaluation-task:" + taskId))
      )
        throw new Error("请先完成问题回答并确认研究计划，再开始研究");
    };
    const activeConversation = async () => {
      await running();
      if (await repo.getSetting("evaluation-task:" + taskId))
        throw new Error("固定对照评测已预先授权研究范围，不能等待人工输入");
      const state = await conversation.state(taskId);
      if (!state.activeRunId) throw new Error("当前没有正在执行的对话回合");
      return state;
    };
    const server = new McpServer({
      name: "consensus-research",
      version: "0.1.0",
    });
    server.registerTool(
      "research_state",
      {
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        description:
          "Read the task, frozen criteria, claims, consensus, hypotheses and assessments. Evidence content is retrieved separately.",
        inputSchema: {},
      },
      async () => {
        const bundle = await repo.getBundle(taskId);
        const state = await conversation.state(taskId);
        return result({
          ...bundle,
          conversation: {
            ...state,
            messages: state.messages.slice(-20),
            runs: state.runs.slice(-10),
            deliveries: state.deliveries
              .slice(-20)
              .map(({ contentMarkdown, ...metadata }) => metadata),
          },
          evidence: bundle.evidence.map(({ content, ...rest }) => rest),
        });
      },
    );
    server.registerTool(
      "ask_user",
      {
        description:
          "Save one batch of necessary questions and release execution while the user answers. Returns immediately; after this tool briefly explain where to answer and END the turn. Never guess an answer or continue research while pending.",
        inputSchema: AskUserInput.shape,
      },
      async (input) => {
        const state = await activeConversation();
        const question = await conversation.ask(
          taskId,
          state.activeRunId!,
          input,
        );
        return result({
          question,
          waitingForUser: true,
          nextAction:
            "End the current turn. The user's answer will resume the conversation.",
        });
      },
    );
    server.registerTool(
      "present_plan",
      {
        description:
          "Save an editable research plan based on the user's clarified requirements. Explicit approval in the plan card is required. End the turn after explaining where to inspect and approve it.",
        inputSchema: PlanContent.shape,
      },
      async (input) => {
        const state = await activeConversation();
        const isPlanRevision =
          state.stage === "research" &&
          state.runs.find((run) => run.id === state.activeRunId)?.kind ===
            "reply";
        if (
          !["planning", "awaiting_plan"].includes(state.stage) &&
          !isPlanRevision
        )
          throw new Error(
            "请先完成需求确认；研究开始后请通过对话说明需要修改的计划",
          );
        const plan = await conversation.proposePlan(
          taskId,
          state.activeRunId!,
          input,
        );
        return result({
          plan,
          waitingForUser: true,
          nextAction: "End the current turn. Wait for explicit plan approval.",
        });
      },
    );
    server.registerTool(
      "progress",
      {
        description:
          "Show a short factual activity update or meaningful finding. Describe actual work completed or the current action. Never invent percentages, results or elapsed work. Routine tool calls already appear in collapsed details.",
        inputSchema: { text: z.string().trim().min(1).max(1500) },
      },
      async ({ text }) => {
        executionSignal?.throwIfAborted();
        const state = await conversation.state(taskId);
        if (!state.activeRunId)
          return result({ recorded: false, reason: "No interactive run" });
        await conversation.activity(taskId, state.activeRunId, text);
        await conversation.reply(taskId, state.activeRunId, {
          content: text,
          phase: "commentary",
        });
        return result({ recorded: true });
      },
    );
    server.registerTool(
      "deliver",
      {
        description:
          "Create an immutable, user-readable snapshot of an existing saved report, consensus, hypothesis or assessment. Provide a short title and useful summary; entityId is required for all kinds except report. Return its artifact link in your concise final response. This does not mark independent review as passed.",
        inputSchema: DeliveryInput.shape,
      },
      async (input) => {
        await guard();
        const state = await conversation.state(taskId);
        const delivery = await conversation.deliver(
          taskId,
          state.activeRunId,
          input,
        );
        return result({
          delivery,
          href: `#/research/${taskId}?artifact=${delivery.id}`,
          nextAction:
            "Link to this artifact and summarize the finding for the user.",
        });
      },
    );
    server.registerTool(
      "evidence_list",
      {
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        description:
          "Read saved source text by character offset. Without ids returns metadata. With ids returns a window and nextOffset/truncated, so all document pages remain accessible.",
        inputSchema: {
          ids: z.array(z.string().uuid()).max(8).optional(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(100).max(60000).default(30000),
        },
      },
      async ({ ids, offset, limit }) => {
        const docs = await repo.listEntities<EvidenceType>(taskId, "evidence");
        return result(
          ids
            ? docs
                .filter((d) => ids.includes(d.id))
                .map((d) => ({
                  ...d,
                  content: d.content.slice(offset, offset + limit),
                  offset,
                  totalCharacters: d.content.length,
                  truncated: offset + limit < d.content.length,
                  nextOffset:
                    offset + limit < d.content.length ? offset + limit : null,
                }))
            : docs.map(({ content, ...rest }) => ({
                ...rest,
                totalCharacters: content.length,
              })),
        );
      },
    );
    server.registerTool(
      "source_fetch",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        description:
          "Fetch and preserve a PUBLIC source URL discovered with web search. Returns original text and stable evidence ID. Date must be supported by the page. Directed hypothesis searches must be marked directed. Sources after consensus freeze are always directed.",
        inputSchema: {
          url: z.string().url(),
          directed: z.boolean().default(false),
          sourceGroup: z.string().max(300).optional(),
        },
      },
      async ({ url, directed, sourceGroup }) => {
        await guard();
        await repo.appendEvent(taskId, "tool", {
          name: "source_fetch",
          status: "running",
          url,
        });
        const document = await fetchSource(url, {
          dataDir: options.dataDir,
          signal: executionSignal,
        });
        return repo.withTaskTransaction(taskId, async (tx) => {
          executionSignal?.throwIfAborted();
          const latest = await tx.getTask(taskId);
          if (latest?.status !== "running") throw new Error("任务已停止");
          const existing = await tx.listEntities<EvidenceType>(
            taskId,
            "evidence",
          );
          const duplicate = existing.find(
            (e) => e.contentHash === document.contentHash,
          );
          if (duplicate)
            return result({
              ...duplicate,
              content: duplicate.content.slice(0, 40000),
              offset: 0,
              totalCharacters: duplicate.content.length,
              truncated: duplicate.content.length > 40000,
              nextOffset: duplicate.content.length > 40000 ? 40000 : null,
              deduplicated: true,
            });
          const frozen = await tx.listEntities(taskId, "consensus");
          const evidence = Evidence.parse({
            id: randomUUID(),
            taskId,
            ...document,
            sourceGroup: sourceGroup ?? document.publisher,
            directed: directed || frozen.length > 0,
            excerpt: document.content.slice(0, 1600),
            metadata: { ...document.metadata, rawPath: document.rawPath },
          });
          await tx.saveEntity("evidence", evidence);
          await tx.updateTask(taskId, { revision: latest.revision + 1 });
          await tx.appendEvent(taskId, "evidence.added", {
            evidenceId: evidence.id,
            title: evidence.title,
            url: evidence.url,
          });
          await tx.appendEvent(taskId, "tool", {
            name: "source_fetch",
            status: "completed",
            evidenceId: evidence.id,
          });
          return result({
            ...evidence,
            content: evidence.content.slice(0, 40000),
            offset: 0,
            totalCharacters: evidence.content.length,
            truncated: evidence.content.length > 40000,
            nextOffset: evidence.content.length > 40000 ? 40000 : null,
          });
        });
      },
    );
    server.registerTool(
      "source_date",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Annotate a missing publication date with an exact date string and verbatim publication-context quote from the saved source. This cannot change an existing date or frozen consensus source. The isolated reviewer checks that it is a publication date, not a forecast/event date.",
        inputSchema: {
          evidenceId: z.string().uuid(),
          dateText: z.string().min(8).max(100),
          dateFormat: z.enum([
            "yyyy-MM-dd",
            "yyyy/MM/dd",
            "yyyy年M月d日",
            "MMMM d, yyyy",
            "MMM d, yyyy",
            "d MMMM yyyy",
            "d MMM yyyy",
            "MM/dd/yyyy",
          ]),
          quote: z.string().min(12).max(4000),
        },
      },
      async ({ evidenceId, dateText, dateFormat, quote }) => {
        await guard();
        return repo.withTaskTransaction(taskId, async (tx) => {
          executionSignal?.throwIfAborted();
          const bundle = await tx.getBundle(taskId),
            source = bundle.evidence.find((e) => e.id === evidenceId);
          if (!source) throw new Error("来源不存在");
          if (
            bundle.task.status !== "running" ||
            bundle.consensus.some((c) => c.evidenceIds.includes(evidenceId))
          )
            throw new Error("已冻结来源的日期不能修改");
          if (source.publishedAt) throw new Error("来源已有发布时间");
          if (
            !normalizeQuote(source.content).includes(normalizeQuote(quote)) ||
            !normalizeQuote(quote).includes(normalizeQuote(dateText))
          )
            throw new Error("日期及其上下文必须逐字出现在原文中");
          const parsedDate = parse(dateText, dateFormat, new Date(0));
          if (!isValid(parsedDate)) throw new Error("日期无法按指定格式解析");
          const publishedAt = new Date(
            Date.UTC(
              parsedDate.getFullYear(),
              parsedDate.getMonth(),
              parsedDate.getDate(),
            ),
          ).toISOString();
          if (Date.parse(publishedAt) > Date.parse(source.retrievedAt))
            throw new Error("发布时间晚于来源获取时间");
          const annotated = {
            ...source,
            publishedAt,
            metadata: {
              ...source.metadata,
              publicationDateBasis: {
                method: "quoted-publication-date",
                dateText,
                dateFormat,
                quote,
                requiresSemanticReview: true,
              },
            },
          };
          await tx.saveEntity("evidence", annotated);
          await tx.updateTask(taskId, { revision: bundle.task.revision + 1 });
          await tx.appendEvent(taskId, "evidence.date_annotated", {
            evidenceId,
            publishedAt,
            quote,
          });
          return result({
            ...annotated,
            content: annotated.content.slice(0, 4000),
            offset: 0,
            totalCharacters: annotated.content.length,
            truncated: annotated.content.length > 4000,
            nextOffset: annotated.content.length > 4000 ? 4000 : null,
          });
        });
      },
    );
    server.registerTool(
      "criteria_freeze",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Freeze task-specific assessment criteria before evaluating outputs. Describe concrete checks, not desired scores.",
        inputSchema: taskCriteriaInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await service.freezeCriteria(taskId, input));
      },
    );
    server.registerTool(
      "claim_add",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Record an actual source actor's claim with a verbatim quote. Evidence IDs must exist. subject is a precise shared proposition with metric, geography and period; reuse identical wording for comparable claims. stance refers to that proposition. Never substitute a generated research persona for a real source actor.",
        inputSchema: claimInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await service.addClaim(taskId, input));
      },
    );
    server.registerTool(
      "consensus_freeze",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Freeze the predeclared public-source consensus sample before directed searches. Positions and independent actors are computed separately for each saved claim subject. Never combine support or opposition across different propositions. Existing snapshots are immutable.",
        inputSchema: consensusInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await service.freezeConsensus(taskId, input));
      },
    );
    server.registerTool(
      "hypothesis_add",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Record a testable candidate insight tied to a frozen consensus, support and counterevidence, mechanism and falsifier. It is valid to find no defensible non-consensus insight.",
        inputSchema: hypothesisInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await service.addHypothesis(taskId, input));
      },
    );
    server.registerTool(
      "hypothesis_resolve",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "After the registered resolution date, verify an existing prediction using newly published outcome evidence. Preserve the original research cutoff and consensus. Include a verbatim outcome quote; do not invent a resolution.",
        inputSchema: hypothesisResolutionInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await service.resolveHypothesis(taskId, input));
      },
    );
    server.registerTool(
      "report_save",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Save a complete research report. Cite material claims using [evidence:UUID]. Separate observations, inference and forecasts; disclose unverified gaps. A normal research report without a non-consensus insight is allowed.",
        inputSchema: { markdown: z.string().min(100).max(180000) },
      },
      async ({ markdown }) => {
        await guard();
        const saved = await service.saveReport(taskId, markdown);
        await repo.appendEvent(taskId, "report.updated", {
          revision: (await repo.getTask(taskId))?.revision,
        });
        return result(saved);
      },
    );
    server.registerTool(
      "research_assess",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Run deterministic checks on saved research and return actionable defects. This does not replace isolated review or future outcome verification.",
        inputSchema: {},
      },
      async () => {
        await guard();
        return result(await service.assess(taskId));
      },
    );
    server.registerTool(
      "calculate",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Compute a deterministic financial calculation. Provide source evidence IDs and clearly state units. Use decimal strings for amounts requiring exact precision, especially above JavaScript safe integer range. Growth = last/first - 1; CAGR annualizes over periods. DCF discounts values starting at period 1.",
        inputSchema: {
          operation: z.enum(["sum", "mean", "ratio", "growth", "cagr", "dcf"]),
          values: z.array(financialValue).min(1).max(1000),
          periods: z.number().positive().optional(),
          rate: z.number().gt(-1).optional(),
          evidenceIds: z.array(z.string().uuid()).min(1),
          unit: z.string().max(100),
        },
      },
      async ({ operation, values, periods, rate, evidenceIds, unit }) => {
        await guard();
        const evidence = await repo.listEntities<EvidenceType>(
          taskId,
          "evidence",
        );
        if (evidenceIds.some((id) => !evidence.some((e) => e.id === id)))
          throw new Error("计算来源不存在");
        const xs = values.map((v) => new FinancialDecimal(v));
        const first = xs[0]!;
        const last = xs.at(-1)!;
        let value: Decimal;
        switch (operation) {
          case "sum":
            value = xs.reduce((a, b) => a.add(b), new FinancialDecimal(0));
            break;
          case "mean":
            value = xs
              .reduce((a, b) => a.add(b), new FinancialDecimal(0))
              .div(xs.length);
            break;
          case "ratio":
            if (xs.length !== 2 || last.isZero())
              throw new Error("ratio 需要两个数且分母不能为零");
            value = first.div(last);
            break;
          case "growth":
            if (xs.length < 2 || first.isZero())
              throw new Error("growth 需要起止值且起始值不能为零");
            value = last.div(first).sub(1);
            break;
          case "cagr":
            if (!periods || !first.isPositive() || last.isNegative())
              throw new Error("CAGR 需要正的起始值、非负终值和期间数");
            value = last
              .div(first)
              .pow(1 / periods)
              .sub(1);
            break;
          case "dcf":
            if (rate === undefined) throw new Error("DCF 需要明确折现率");
            value = xs.reduce(
              (a, b, i) =>
                a.add(b.div(new FinancialDecimal(1).add(rate).pow(i + 1))),
              new FinancialDecimal(0),
            );
            break;
        }
        if (!value.isFinite()) throw new Error("计算结果不是有限数值");
        const calculation = {
          operation,
          values,
          periods,
          rate,
          evidenceIds,
          unit,
          result: value.toString(),
        };
        await repo.withTaskTransaction(taskId, async (tx) => {
          executionSignal?.throwIfAborted();
          if ((await tx.getTask(taskId))?.status !== "running")
            throw new Error("任务已停止");
          await tx.appendEvent(taskId, "calculation", calculation);
        });
        return result(calculation);
      },
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    reply.hijack();
    reply.raw.once("close", () => {
      void transport.close();
      void server.close();
    });
    await transport.handleRequest(request.raw, reply.raw, request.body);
  };
}
