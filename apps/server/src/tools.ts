import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  AskUserInput,
  DeliveryInput,
  Evidence,
  type Evidence as EvidenceType,
  PlanContent,
} from "@consensus/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isValid, parse } from "date-fns";
import { Decimal } from "decimal.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ConversationService } from "./conversation.js";
import type { Repository } from "./db/repository.js";
import { ChartService, chartInputSchema } from "./domain/chart.js";
import {
  claimInputSchema,
  consensusInputSchema,
  hypothesisInputSchema,
  hypothesisResolutionInputSchema,
  normalizeQuote,
  ResearchService,
  taskCriteriaInputSchema,
} from "./domain/index.js";
import {
  propositionInputSchema,
  ResearchNotebook,
  reportOutlineInputSchema,
  researchWorkInputSchema,
  type SearchRecord,
  samplingPlanInputSchema,
  sourceLinkInputSchema,
} from "./domain/research.js";
import { ResearchProviders } from "./research-providers.js";
import { pendingNativeSearches } from "./runtime/native-search.js";
import { fetchSource } from "./sources/index.js";
import type { ToolSettings } from "./tool-settings.js";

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

export function taskToken(secret: string, taskId: string, role = "researcher") {
  return createHmac("sha256", secret)
    .update(role === "researcher" ? taskId : `${taskId}:${role}`)
    .digest("base64url");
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
  baseRepo: Repository,
  options: {
    secret: string;
    dataDir: string;
    toolSettings?: ToolSettings;
    signalFor: (id: string) => AbortSignal | undefined;
  },
) {
  return async (rawRequest: unknown, rawReply: unknown) => {
    let repo = baseRepo;
    const request = rawRequest as FastifyRequest;
    const reply = rawReply as FastifyReply;
    const parsed = z
      .object({ taskId: z.string().uuid() })
      .safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid task" });
    const { taskId } = parsed.data;
    const role = z
      .enum(["researcher", "investigator", "writer", "reviewer"])
      .safeParse(request.headers["x-research-role"] ?? "researcher");
    if (!role.success) return reply.code(401).send({ error: "Invalid role" });
    if (
      !authorized(
        request.headers.authorization,
        taskToken(options.secret, taskId, role.data),
      )
    )
      return reply.code(401).send({ error: "Unauthorized" });
    const task = await repo.getTask(taskId);
    if (!task) return reply.code(404).send({ error: "Task not found" });
    if (request.method !== "POST")
      return reply.code(405).send({ error: "Use POST" });
    let service = new ResearchService(repo);
    let conversation = new ConversationService(repo);
    let notebook = new ResearchNotebook(repo);
    const credentials =
      task.ownerId && options.toolSettings
        ? await options.toolSettings.connection(task.ownerId)
        : undefined;
    const providers = credentials
      ? new ResearchProviders(credentials)
      : undefined;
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
    // Only domain writes execute in a database transaction; network reads never hold the task lock.
    const writes = new Set([
      "ask_user",
      "present_plan",
      "progress",
      "research_assess",
      "chart_save",
      "claim_add",
      "criteria_freeze",
      "consensus_freeze",
      "hypothesis_add",
      "hypothesis_resolve",
      "report_save",
      "source_date",
      "sampling_plan_save",
      "native_search_record",
      "proposition_save",
      "source_link",
      "research_work_update",
      "report_outline_save",
      "deliver",
      "calculate",
    ]);
    const investigatorTools = new Set([
      "research_state",
      "research_searches",
      "evidence_list",
      "web_search",
      "source_fetch",
      "source_date",
      "company_filings",
      "company_facts",
      "calculate",
    ]);
    const readTools = new Set([
      "research_state",
      "research_searches",
      "evidence_list",
    ]);
    const networkWrites = new Set([
      "source_fetch",
      "web_search",
      "company_filings",
      "company_facts",
    ]);
    let operationReceipt: { key: string; fingerprint: string } | undefined;
    const cachedReceipt = async (
      database: Repository,
      receipt: { key: string; fingerprint: string },
    ) => {
      const cached = await database.getSetting<{
        fingerprint: string;
        result: CallToolResult;
      }>(receipt.key);
      if (cached && cached.fingerprint !== receipt.fingerprint)
        throw new Error("相同操作编号不能用于不同内容");
      return cached?.result;
    };
    // Network requests finish before the task transaction starts. Data and its receipt commit together.
    const commitNetwork = (work: (tx: Repository) => Promise<CallToolResult>) =>
      baseRepo.withTaskTransaction(taskId, async (database) => {
        const tx = database as Repository;
        if (operationReceipt) {
          const cached = await cachedReceipt(tx, operationReceipt);
          if (cached) return cached;
        }
        const output = await work(tx);
        if (operationReceipt)
          await tx.setSetting(operationReceipt.key, {
            fingerprint: operationReceipt.fingerprint,
            result: output,
          });
        return output;
      });
    const registerTool = <S extends z.ZodRawShape>(
      name: string,
      config: {
        description?: string;
        inputSchema: S;
        annotations?: {
          readOnlyHint?: boolean;
          destructiveHint?: boolean;
          idempotentHint?: boolean;
          openWorldHint?: boolean;
        };
      },
      callback: (input: z.output<z.ZodObject<S>>) => Promise<CallToolResult>,
    ) => {
      if (
        name === "native_search_record" &&
        task.modelBinding?.source !== "codex" &&
        !task.modelProvider?.startsWith("codex:")
      )
        return;
      if (role.data === "reviewer" && name !== "evidence_list") return;
      if (role.data === "writer" && !readTools.has(name)) return;
      if (role.data === "investigator" && !investigatorTools.has(name)) return;
      server.registerTool<z.ZodRawShape, z.ZodRawShape>(
        name,
        config,
        async (input) => {
          const operation = request.headers["x-research-operation-id"];
          if (
            (!writes.has(name) && !networkWrites.has(name)) ||
            typeof operation !== "string"
          )
            return callback(input as z.output<z.ZodObject<S>>);
          if (operation.length > 250) throw new Error("操作编号过长");
          const key =
            "tool-operation:" +
            taskId +
            ":" +
            createHash("sha256").update(operation).digest("hex");
          const fingerprint = createHash("sha256")
            .update(JSON.stringify({ name, input, role: role.data }))
            .digest("hex");
          if (networkWrites.has(name))
            return baseRepo.withLock(key, async () => {
              operationReceipt = { key, fingerprint };
              const cached = await cachedReceipt(baseRepo, operationReceipt);
              return cached ?? callback(input as z.output<z.ZodObject<S>>);
            });
          return baseRepo.withTaskTransaction(taskId, async (tx) => {
            const cached = await (tx as Repository).getSetting<{
              fingerprint: string;
              result: CallToolResult;
            }>(key);
            if (cached) {
              if (cached.fingerprint !== fingerprint)
                throw new Error("相同操作编号不能用于不同内容");
              return cached.result;
            }
            repo = tx as Repository;
            service = new ResearchService(tx);
            conversation = new ConversationService(tx);
            notebook = new ResearchNotebook(tx);
            const output = await callback(input as z.output<z.ZodObject<S>>);
            if (!output.isError)
              await (tx as Repository).setSetting(key, {
                fingerprint,
                result: output,
              });
            return output;
          });
        },
      );
    };
    registerTool(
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
        const research = await notebook.state(taskId);
        return result({
          ...bundle,
          toolAvailability: {
            nativeSearch:
              task.modelBinding?.source === "codex" ||
              Boolean(task.modelProvider?.startsWith("codex:")),
            searchProviders: (["tavily", "exa"] as const).filter(
              (name) =>
                credentials?.providers[name].enabled &&
                credentials.providers[name].apiKey,
            ),
            dynamicPages: Boolean(
              credentials?.providers.firecrawl.enabled &&
                credentials.providers.firecrawl.apiKey,
            ),
            structuredPdf: Boolean(credentials?.doclingEnabled),
            secDisclosures: Boolean(credentials?.secUserAgent),
          },
          research: {
            ...research,
            searches: research.searches.map(({ results, ...entry }) => ({
              ...entry,
              resultCount:
                entry.resultSetAvailable === false ? null : results.length,
            })),
            searchResultsTool: "research_searches",
            pendingNativeSearches: await pendingNativeSearches(repo, taskId),
          },
          investigations: await repo.listEntities(taskId, "investigations"),
          calculations: await repo.listEntities(taskId, "calculations"),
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
    registerTool(
      "research_searches",
      {
        description:
          "Read recorded search results by query ID or page. Dates remain discovery hints; source_fetch is required before citing.",
        inputSchema: {
          ids: z.array(z.string().uuid()).max(10).optional(),
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(10).default(3),
        },
      },
      async ({ ids, offset, limit }) => {
        const searches = (await notebook.state(taskId)).searches.filter(
          (item) => !ids || ids.includes(item.id),
        );
        return result({
          records: searches.slice(offset, offset + limit),
          pendingNativeSearches: await pendingNativeSearches(repo, taskId),
          total: searches.length,
          nextOffset: offset + limit < searches.length ? offset + limit : null,
        });
      },
    );
    registerTool(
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
    registerTool(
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
          !["clarification", "planning", "awaiting_plan"].includes(
            state.stage,
          ) &&
          !isPlanRevision
        )
          throw new Error(
            "请先回答当前待确认问题；研究开始后请通过对话说明需要修改的计划",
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
    registerTool(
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
    registerTool(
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
    registerTool(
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
    registerTool(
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
          searchId: z.string().uuid().optional(),
        },
      },
      async ({ url, directed, sourceGroup, searchId }) => {
        await guard();
        if (task.researchVersion === 2)
          await notebook.assertSearchAllowed(taskId);
        const query = searchId
          ? (
              await repo.listEntities<SearchRecord>(taskId, "search_records")
            ).find((item) => item.id === searchId)
          : undefined;
        if (
          searchId &&
          (!query ||
            (!query.results.some(
              (item) => new URL(item.url).href === new URL(url).href,
            ) &&
              !(
                query.provider === "codex" &&
                query.resultSetAvailable === false &&
                query.nativeAudit
              )))
        )
          throw new Error("查询记录中没有这个来源地址");
        await repo.appendEvent(taskId, "tool", {
          name: "source_fetch",
          status: "running",
          url,
        });
        const document = await (providers
          ? providers.fetch.bind(providers)
          : fetchSource)(url, {
          dataDir: options.dataDir,
          signal: executionSignal,
        });
        return commitNetwork(async (tx) => {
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
          if (duplicate) {
            await tx.appendEvent(taskId, "evidence.discovered", {
              evidenceId: duplicate.id,
              searchId: searchId ?? null,
              searchLinkVerified: searchId
                ? query?.resultSetAvailable !== false
                : null,
              url,
            });
            return result({
              ...duplicate,
              content: duplicate.content.slice(0, 40000),
              offset: 0,
              totalCharacters: duplicate.content.length,
              truncated: duplicate.content.length > 40000,
              nextOffset: duplicate.content.length > 40000 ? 40000 : null,
              deduplicated: true,
            });
          }
          const frozen = await tx.listEntities(taskId, "consensus");
          const evidence = Evidence.parse({
            id: randomUUID(),
            taskId,
            ...document,
            sourceGroup: sourceGroup ?? document.publisher,
            directed:
              directed ||
              (query && query.purpose !== "sampling") ||
              frozen.length > 0,
            excerpt: document.content.slice(0, 1600),
            metadata: {
              ...document.metadata,
              rawPath: document.rawPath,
              ...(searchId
                ? {
                    searchId,
                    searchLinkVerified: query?.resultSetAvailable !== false,
                  }
                : {}),
              researchCutoff: task.asOf,
            },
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
    registerTool(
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
    registerTool(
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
    registerTool(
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
    registerTool(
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
    registerTool(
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
    registerTool(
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
    registerTool(
      "report_save",
      {
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        description:
          "Save a complete research report. Cite material claims using [evidence:UUID]. Separate observations, inference and forecasts; disclose unverified gaps. A normal research report without a non-consensus insight is allowed. Freeze task criteria before research results. Only legacy tasks already containing research results may explicitly use recoveryMode=missing_criteria; their report records the missing preregistration and receives independent diagnosis without claiming a passing assessment.",
        inputSchema: {
          markdown: z.string().min(100).max(180000),
          recoveryMode: z.literal("missing_criteria").optional(),
        },
      },
      async ({ markdown, recoveryMode }) => {
        await guard();
        const saved = await service.saveReport(taskId, markdown, {
          recoveryMode,
        });
        await repo.appendEvent(taskId, "report.updated", {
          revision: (await repo.getTask(taskId))?.revision,
        });
        return result(saved);
      },
    );
    registerTool(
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
    registerTool(
      "chart_save",
      {
        description:
          "Generate an immutable bar/line chart from saved calculations. Use matching units, explicit periods and original sources. Cite the returned [figure:UUID] as its own paragraph in the report.",
        inputSchema: chartInputSchema.shape,
      },
      async (input) => {
        await guard();
        const figure = await new ChartService(repo, {
          dataDir: options.dataDir,
        }).save(taskId, input, { signal: executionSignal });
        return result({ figureId: figure.id, reference: figure.reference });
      },
    );
    registerTool(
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
          const id = randomUUID();
          await tx.saveEntity("calculations", {
            id,
            taskId,
            createdAt: new Date().toISOString(),
            ...calculation,
          });
          Object.assign(calculation, { id });
          await tx.appendEvent(taskId, "calculation", calculation);
        });
        return result(calculation);
      },
    );

    registerTool(
      "native_search_record",
      {
        description:
          "Register the purpose of an actually completed Codex native search. Read pendingNativeSearches from research_searches to obtain nativeItemId. Only original runtime events establish query/time; never invent an ID or claim unavailable result sets are empty. Register before fetching sources. Sampling requires prior sampling plan and no frozen consensus; directed/counter_evidence require the relevant consensus to have been frozen before the search began.",
        inputSchema: {
          nativeItemId: z.string().min(1).max(500),
          purpose: z.enum(["sampling", "directed", "counter_evidence"]),
          propositionId: z.string().uuid().optional(),
        },
      },
      async (input) => {
        await guard();
        return result(await notebook.recordNativeSearch(taskId, input));
      },
    );
    registerTool(
      "sampling_plan_save",
      {
        description:
          "Register the public-source sampling plan before any searches. Revisions require a reason and preserve history.",
        inputSchema: samplingPlanInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await notebook.saveSamplingPlan(taskId, input));
      },
    );
    registerTool(
      "proposition_save",
      {
        description:
          "Register a stable research proposition with entity, metric, geography, period and direction. Reuse its id for all comparable claims.",
        inputSchema: propositionInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await notebook.saveProposition(taskId, input));
      },
    );
    registerTool(
      "source_link",
      {
        description:
          "Record a verified relationship between a source and its original source; supply the actual attribution quote.",
        inputSchema: sourceLinkInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await notebook.linkSource(taskId, input));
      },
    );
    registerTool(
      "research_work_update",
      {
        description:
          "Persist unresolved questions, conflicting evidence, rejected hypotheses and next actions with evidence references. Read it after interruption.",
        inputSchema: researchWorkInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await notebook.updateWork(taskId, input));
      },
    );
    registerTool(
      "report_outline_save",
      {
        description:
          "Save the report analysis structure and key claims with evidence and calculation IDs before writing the full report. Identify remaining gaps.",
        inputSchema: reportOutlineInputSchema.shape,
      },
      async (input) => {
        await guard();
        return result(await notebook.saveOutline(taskId, input));
      },
    );
    registerTool(
      "web_search",
      {
        description:
          "Discover PUBLIC URLs using Tavily, or Exa for complementary coverage. Snippets and provider dates are discovery hints, not evidence. Sampling plan must exist; directed and counter-evidence queries require frozen consensus.",
        inputSchema: {
          query: z.string().min(3).max(2000),
          provider: z.enum(["tavily", "exa"]).default("tavily"),
          purpose: z.enum(["sampling", "directed", "counter_evidence"]),
          propositionId: z.string().uuid().optional(),
          domains: z.array(z.string().max(200)).max(20).optional(),
          language: z.enum(["zh", "en"]).optional(),
          startDate: z.string().optional(),
          endDate: z.string().optional(),
          limit: z.number().int().min(1).max(20).default(8),
        },
      },
      async (input) => {
        await guard();
        await notebook.assertSearchAllowed(taskId);
        if (!providers) throw new Error("请在研究工具设置中配置搜索 API");
        const filters = {
          domains: input.domains,
          language: input.language,
          startDate: input.startDate,
          endDate: input.endDate ?? task.asOf.slice(0, 10),
        };
        if (filters.endDate > task.asOf.slice(0, 10))
          throw new Error("搜索截止日期不能超过研究截止时间");
        // Validate phase before spending provider credits, then preserve both success and failure.
        const frozen = await repo.listEntities(taskId, "consensus");
        if (input.purpose !== "sampling" && !frozen.length)
          throw new Error("请先冻结共识样本，再开展定向调查");
        if (input.purpose === "sampling" && frozen.length)
          throw new Error("共识已冻结，请标记后续定向调查");
        let response: Awaited<ReturnType<ResearchProviders["search"]>>;
        try {
          response = await providers.search(
            {
              query: input.query,
              provider: input.provider,
              limit: input.limit,
              ...filters,
            },
            executionSignal,
          );
        } catch (error) {
          return commitNetwork(async (tx) => {
            const message =
              error instanceof Error
                ? error.message.slice(0, 1000)
                : "搜索服务失败";
            const saved = await new ResearchNotebook(tx).recordSearch(taskId, {
              provider: input.provider,
              query: input.query,
              purpose: input.purpose,
              propositionId: input.propositionId,
              filters,
              results: [],
              status: "failed",
              error: message,
            });
            return {
              ...result({ searchId: saved.id, error: message }),
              isError: true,
            };
          });
        }
        return commitNetwork(async (tx) => {
          const saved = await new ResearchNotebook(tx).recordSearch(taskId, {
            ...response,
            purpose: input.purpose,
            propositionId: input.propositionId,
            filters,
            status: "succeeded",
          });
          return result({
            ...response,
            searchId: saved.id,
            notice:
              "Search results are discovery leads. Fetch originals before citing.",
          });
        });
      },
    );
    const secSchema = {
      cik: z.string().regex(/^\d{1,10}$/),
      asOf: z.string().datetime().optional(),
      purpose: z.enum(["sampling", "directed", "counter_evidence"]),
      propositionId: z.string().uuid().optional(),
    };
    const secQuery = async (
      input: z.infer<z.ZodObject<typeof secSchema>>,
      kind: string,
      execute: (asOf: string) => Promise<{
        sourceUrl: string;
        usage: Record<string, unknown>;
        records?: Array<Record<string, unknown>>;
        warnings?: string[];
        retrievedAt?: string;
      }>,
    ) => {
      await guard();
      await notebook.assertSearchAllowed(taskId);
      const asOf = input.asOf ?? task.asOf;
      if (Date.parse(asOf) > Date.parse(task.asOf))
        throw new Error("查询时间不能超过研究截止时间");
      const frozen = await repo.listEntities(taskId, "consensus");
      if ((input.purpose === "sampling") === Boolean(frozen.length))
        throw new Error("查询用途与共识冻结状态不匹配");
      const record = {
        provider: "sec" as const,
        query: kind + " CIK " + input.cik,
        purpose: input.purpose,
        propositionId: input.propositionId,
        filters: { ...input, asOf },
      };
      let response: Awaited<ReturnType<typeof execute>>;
      try {
        response = await execute(asOf);
      } catch (error) {
        return commitNetwork(async (tx) => {
          const message =
            error instanceof Error
              ? error.message.slice(0, 1000)
              : "SEC 查询失败";
          const saved = await new ResearchNotebook(tx).recordSearch(taskId, {
            ...record,
            results: [],
            status: "failed",
            error: message,
          });
          return {
            ...result({ searchId: saved.id, error: message }),
            isError: true,
          };
        });
      }
      return commitNetwork(async (tx) => {
        const saved = await new ResearchNotebook(tx).recordSearch(taskId, {
          ...record,
          results: response.records
            ? response.records.map((item) => {
                const filing = z
                  .object({
                    url: z.string().url(),
                    form: z.string(),
                    filed: z.string(),
                  })
                  .parse(item);
                return {
                  url: filing.url,
                  title: filing.form,
                  publishedAt: filing.filed,
                  dateBasis: "regulatory_filing_date",
                };
              })
            : [{ url: response.sourceUrl, title: kind }],
          status: "succeeded",
          usage: response.usage,
          warnings: response.warnings,
          searchedAt: response.retrievedAt,
        });
        return result({ ...response, searchId: saved.id });
      });
    };
    registerTool(
      "company_filings",
      {
        description:
          "Find SEC original filings before the research cutoff. Register sampling first and fetch original filing URLs before citing.",
        inputSchema: {
          ...secSchema,
          forms: z.array(z.string()).max(10).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
      },
      async (input) =>
        secQuery(input, "SEC filings", (asOf) => {
          if (!providers) throw new Error("请配置研究工具");
          return providers.filings(
            { cik: input.cik, asOf, forms: input.forms, limit: input.limit },
            executionSignal,
          );
        }),
    );
    registerTool(
      "company_facts",
      {
        description:
          "Read SEC structured financial observations with filing dates, units and periods. Verify original filings and preserve each revision's accession.",
        inputSchema: {
          ...secSchema,
          concepts: z.array(z.string()).max(30).optional(),
        },
      },
      async (input) =>
        secQuery(input, "SEC company facts", (asOf) => {
          if (!providers) throw new Error("请配置研究工具");
          return providers.companyFacts(
            { cik: input.cik, asOf, concepts: input.concepts },
            executionSignal,
          );
        }),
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
