import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ConnectionDraftSchema, Id, SessionMetadataSchema, type ConnectionDraft, type LegacyEntity, type LegacySummary, type ModelImport, type SessionSummary } from "@consensus/web-contracts";
import { KeyCipher } from "../models/crypto.js";
import type { ModelService } from "../models/service.js";
import type { Identity } from "./app.js";
import { WebError } from "./errors.js";
import { stringify } from "csv-stringify/sync";
import { csvOptions } from "./exports.js";

const PageQuery = z.object({ offset: z.coerce.number().int().min(0).max(100000).default(0), limit: z.coerce.number().int().min(1).max(100).default(30) });
const missing = () => new WebError("NOT_FOUND", "记录不存在或不属于当前账户。", 404);
const text = (value: unknown) => typeof value === "string" ? value : "";
const date = (value: Date | string) => new Date(value).toISOString();
function sourceUrl(value: unknown) {
  try { const url = new URL(text(value)); return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined; } catch { return undefined; }
}
const entity = (row: { id: string; kind: string; payload: Record<string, unknown> }): LegacyEntity => ({
  id: row.id, kind: row.kind, title: text(row.payload.title) || text(row.payload.subject) || row.kind,
  content: ["content", "contentMarkdown", "statement", "summary", "markdown", "quote", "divergence", "mechanism", "falsifier", "prediction", "outcome"].map(key => text(row.payload[key])).filter(Boolean).join("\n\n"),
  details: publicLegacy(row.payload),
  url: sourceUrl(row.payload.url),
});
function publicLegacy(payload: Record<string, unknown>): Record<string, unknown> {
  // 历史业务记录完整保留；凭据及服务端文件地址不进入网页或下载内容。
  return JSON.parse(JSON.stringify(payload, (key, value) => /^(apiKey|encryptedApiKey|authorization|accessToken|secret|password|storagePath|localPath|png)$/i.test(key) ? undefined : /url$/i.test(key) ? sourceUrl(value) : value)) as Record<string, unknown>;
}
// pending 是持久交互状态；等待回答也属于尚未完成的研究。
const sessionStatusSql = `CASE WHEN w.discussion->'pending' IS NOT NULL AND w.discussion->'pending'<>'null'::jsonb THEN 'waiting_user'
  WHEN s.run->>'status'='running' AND NOT EXISTS(SELECT 1 FROM web_requests r WHERE r.owner_id=w.owner_id AND r.session_id=w.session_id AND r.status='active')
    THEN 'interrupted' ELSE s.run->>'status' END`;
const summary = (row: { id: string; payload: Record<string, unknown>; created_at: Date }): LegacySummary => ({ id: row.id, title: text(row.payload.title), status: text(row.payload.status), createdAt: date(row.created_at) });

export class ProductService {
  constructor(readonly pool: Pool, readonly models: ModelService, readonly cipher: KeyCipher) {}
  async hasLegacy(table: "research_tasks" | "research_entities" | "research_figure_images" | "model_providers") {
    return Boolean((await this.pool.query("SELECT to_regclass($1) AS relation", [table])).rows[0].relation);
  }
  async list(ownerId: string, archived: boolean, offset: number, limit: number, query = "", filter = "all") {
    // 搜索和筛选在分页之前执行，数量统计覆盖账户的全部研究。
    const result = (await this.pool.query(`WITH scoped AS (SELECT w.session_id,w.title,w.title_status,w.archived,GREATEST(w.updated_at,s.updated_at) AS updated_at,
      COALESCE(w.initial_question,s.run->>'prompt','') AS question,s.settings#>>'{researchContext,informationCutoff}' AS information_cutoff,
      ${sessionStatusSql} AS status
      FROM web_sessions w JOIN research_sessions s ON s.owner_id=w.owner_id AND s.id=w.session_id
      WHERE w.owner_id=$1 AND w.archived=$2), filtered AS (SELECT * FROM scoped
      WHERE strpos(lower(title||' '||question),lower($5))>0 AND ($6='all' OR ($6='active' AND status IN ('running','waiting_user'))
      OR ($6='finished' AND status='completed') OR ($6='stopped' AND status IN ('failed','cancelled','interrupted')))),
      page AS (SELECT * FROM filtered ORDER BY updated_at DESC,session_id DESC LIMIT $3 OFFSET $4)
      SELECT (SELECT count(*) FROM scoped) AS total,(SELECT count(*) FROM scoped WHERE status IN ('running','waiting_user')) AS active_count,
      (SELECT count(*) FROM filtered) AS matched_total,COALESCE((SELECT json_agg(page ORDER BY updated_at DESC,session_id DESC) FROM page),'[]'::json) AS items`,
    [ownerId, archived, limit + 1, offset, query.trim(), filter])).rows[0];
    const rows = result.items as Array<{ session_id: string; title: string; title_status: SessionSummary["titleStatus"]; archived: boolean; updated_at: string; status: string | null; question: string; information_cutoff: string | null }>;
    return { items: rows.slice(0, limit).map((row): SessionSummary => ({ sessionId: row.session_id, title: row.title, titleStatus: row.title_status, archived: row.archived,
      updatedAt: date(row.updated_at), status: row.status, question: row.question, informationCutoff: row.information_cutoff ?? undefined })),
      nextOffset: rows.length > limit ? offset + limit : null, total: Number(result.total), activeCount: Number(result.active_count), matchedTotal: Number(result.matched_total) };
  }
  async metadata(ownerId: string, sessionId: string, input: z.infer<typeof SessionMetadataSchema>) {
    const row = (await this.pool.query(`UPDATE web_sessions SET title=COALESCE($3,title),archived=COALESCE($4,archived),updated_at=clock_timestamp(),
      title_source=CASE WHEN $3 IS NOT NULL THEN 'manual' ELSE title_source END,title_status=CASE WHEN $3 IS NOT NULL THEN 'ready' ELSE title_status END
      WHERE owner_id=$1 AND session_id=$2 RETURNING session_id,title,title_status,archived,updated_at`, [ownerId, sessionId, input.title ?? null, input.archived ?? null])).rows[0];
    if (!row) throw missing();
    return this.getMetadata(ownerId, sessionId);
  }
  async getMetadata(ownerId: string, sessionId: string): Promise<SessionSummary> {
    const row = (await this.pool.query(`SELECT w.session_id,w.title,w.title_status,w.archived,GREATEST(w.updated_at,s.updated_at) AS updated_at,
      COALESCE(w.initial_question,s.run->>'prompt','') AS question,s.settings#>>'{researchContext,informationCutoff}' AS information_cutoff,
      ${sessionStatusSql} AS status FROM web_sessions w JOIN research_sessions s ON s.owner_id=w.owner_id AND s.id=w.session_id
      WHERE w.owner_id=$1 AND w.session_id=$2`, [ownerId, sessionId])).rows[0];
    if (!row) throw missing();
    return { sessionId: row.session_id, title: row.title, titleStatus: row.title_status, archived: row.archived, updatedAt: date(row.updated_at),
      status: row.status, question: row.question, informationCutoff: row.information_cutoff ?? undefined };
  }
  async imports(ownerId: string): Promise<ModelImport[]> {
    return (await this.pool.query("SELECT id,name,draft,issue,imported_at FROM web_model_imports WHERE owner_id=$1 ORDER BY created_at,id", [ownerId])).rows
      .map(row => ({ id: row.id, name: row.name, draft: row.draft, issue: row.issue, importedAt: row.imported_at ? date(row.imported_at) : null }));
  }
  async importModel(ownerId: string, id: string) {
    const client = await this.pool.connect();
    try {
      // 持有会话锁期间调用模型服务；不在数据库事务内等待网络验证。
      await client.query("SELECT pg_advisory_lock(58218,hashtext($1))", [id]);
      const row = (await client.query("SELECT * FROM web_model_imports WHERE owner_id=$1 AND id=$2", [ownerId, id])).rows[0];
      if (!row) throw missing();
      if (row.issue || !row.draft || !row.encrypted_key) throw new WebError("MODEL_IMPORT_UNAVAILABLE", row.issue ?? "旧模型需要重新配置。", 409);
      if (row.imported_at) {
        const found = (await this.models.listConnections(ownerId)).find(c => c.id === id);
        if (!found) throw new WebError("MODEL_IMPORT_DELETED", "已导入的连接已被删除，请新建模型连接。", 409);
        return found;
      }
      const draft = ConnectionDraftSchema.parse(row.draft);
      const result = await this.models.importConnection(ownerId, { ...draft, apiKey: this.cipher.decrypt(row.encrypted_key, ownerId, id) }, id);
      await client.query("UPDATE web_model_imports SET imported_at=now() WHERE owner_id=$1 AND id=$2", [ownerId, id]);
      return result;
    } finally { await client.query("SELECT pg_advisory_unlock(58218,hashtext($1))", [id]).catch(() => {}); client.release(); }
  }
  async stageLegacyModels(secret?: string) {
    if (!await this.hasLegacy("model_providers")) return;
    const rows = (await this.pool.query(`SELECT p.*,i.id AS import_id FROM model_providers p JOIN app_users u ON u.id=p.owner_id
      LEFT JOIN web_model_imports i ON i.owner_id=p.owner_id AND i.legacy_id=p.id
      WHERE i.id IS NULL OR (i.issue IS NOT NULL AND i.imported_at IS NULL)`)).rows;
    for (const row of rows) {
      const id = row.import_id ?? randomUUID(); let draft: ConnectionDraft | undefined, encrypted: unknown, issue: string | null = null;
      try {
        if (!secret) throw new Error("缺少原部署的 MODEL_SECRET 或 MCP_SECRET，管理员配置后可重新导入。");
        const adapter = row.configuration?.adapter;
        if (adapter && !["generic", "openai", "anthropic", "moonshot", "alibaba", "deepseek", "openrouter"].includes(adapter)) throw new Error("旧模型协议需要在新模型设置中重新配置。");
        const api = row.protocol === "anthropic" || row.protocol === "anthropic_messages" ? "anthropic-messages" : row.protocol === "openai_compatible" ? "openai-completions" : undefined;
        if (!api) throw new Error("旧模型协议需要在新模型设置中重新配置。");
        const profile = row.configuration?.profile ?? {};
        draft = ConnectionDraftSchema.parse({ source: "custom", name: row.name, modelId: row.model_id, api, baseUrl: row.base_url, fullUrl: row.full_url, enabled: row.enabled,
          profile: { contextWindow: profile.contextWindow ?? undefined, maxTokens: profile.maxOutputTokens ?? undefined,
            reasoning: typeof row.capabilities?.reasoning === "boolean" ? row.capabilities.reasoning : undefined,
            input: typeof row.capabilities?.vision === "boolean" ? row.capabilities.vision ? ["text", "image"] : ["text"] : undefined,
            compat: profile.tokenParameter ? { maxTokensField: profile.tokenParameter } : undefined } });
        const [iv, tag, data] = String(row.encrypted_api_key).split(".").map(value => Buffer.from(value, "base64url"));
        if (!iv || !tag || !data) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(secret).update("\0model-provider").digest(), iv);
        decipher.setAuthTag(tag);
        const key = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
        encrypted = this.cipher.encrypt(key, row.owner_id, id);
      } catch (error) {
        issue = error instanceof Error && error.message.startsWith("旧模型") ? error.message : !secret ? "缺少原部署解密密钥，请管理员配置后重试。" : "旧模型配置或密钥无法转换，请重新配置。";
      }
      // 缺少密钥时不写不可重试记录；管理员补齐配置后下一次发布自动准备。
      if (!secret) continue;
      await this.pool.query(`INSERT INTO web_model_imports(id,owner_id,legacy_id,name,draft,encrypted_key,issue) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(owner_id,legacy_id) DO UPDATE SET id=EXCLUDED.id,name=EXCLUDED.name,draft=EXCLUDED.draft,encrypted_key=EXCLUDED.encrypted_key,issue=EXCLUDED.issue
        WHERE web_model_imports.issue IS NOT NULL AND web_model_imports.imported_at IS NULL`, [id, row.owner_id, row.id, row.name, draft ?? null, encrypted ?? null, issue]);
    }
  }
  async routes(api: FastifyInstance, identity: (request: FastifyRequest) => Identity) {
    api.get("/sessions/:sessionId/metadata", async request => {
      const { sessionId } = z.object({ sessionId: Id }).parse(request.params);
      return this.getMetadata(identity(request).ownerId, sessionId);
    });
    api.get("/sessions", request => {
      const input = PageQuery.extend({ archived: z.enum(["true", "false"]).default("false"), query: z.string().max(2000).default(""), status: z.enum(["all", "active", "finished", "stopped"]).default("all") }).parse(request.query);
      return this.list(identity(request).ownerId, input.archived === "true", input.offset, input.limit, input.query, input.status);
    });
    api.put("/sessions/:sessionId/metadata", request => this.metadata(identity(request).ownerId, z.object({ sessionId: Id }).parse(request.params).sessionId, SessionMetadataSchema.parse(request.body)));
    api.get("/models/imports", request => this.imports(identity(request).ownerId));
    api.post("/models/imports/:importId", request => this.importModel(identity(request).ownerId, z.object({ importId: Id }).parse(request.params).importId));
    api.get("/legacy/research", async request => {
      const { offset, limit } = PageQuery.parse(request.query);
      if (!await this.hasLegacy("research_tasks")) return { items: [], nextOffset: null };
      const rows = (await this.pool.query("SELECT id,payload,created_at FROM research_tasks WHERE owner_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3", [identity(request).ownerId, limit + 1, offset])).rows;
      return { items: rows.slice(0, limit).map(summary), nextOffset: rows.length > limit ? offset + limit : null };
    });
    api.get("/legacy/research/:taskId", async request => {
      const { taskId } = z.object({ taskId: Id }).parse(request.params), { offset, limit, kind } = PageQuery.extend({ kind: z.string().max(100).optional() }).parse(request.query);
      if (!await this.hasLegacy("research_tasks")) throw missing();
      const task = (await this.pool.query("SELECT id,payload,created_at FROM research_tasks WHERE owner_id=$1 AND id=$2", [identity(request).ownerId, taskId])).rows[0];
      if (!task) throw missing();
      const rows = await this.hasLegacy("research_entities") ? (await this.pool.query("SELECT id,kind,payload FROM research_entities WHERE task_id=$1 AND ($4::text IS NULL OR kind=$4) ORDER BY kind,payload->>'createdAt',id LIMIT $2 OFFSET $3", [taskId, limit + 1, offset, kind ?? null])).rows : [];
      const entities = rows.slice(0, limit).map(entity);
      return { ...summary(task), question: text(task.payload.question), reportMarkdown: text(task.payload.reportMarkdown), entities, nextOffset: rows.length > limit ? offset + limit : null };
    });
    api.get("/legacy/research/:taskId/export", async (request, reply) => {
      const { taskId } = z.object({ taskId: Id }).parse(request.params);
      const { format } = z.object({ format: z.enum(["json", "csv"]) }).parse(request.query);
      if (!await this.hasLegacy("research_tasks")) throw missing();
      const task = (await this.pool.query("SELECT payload FROM research_tasks WHERE owner_id=$1 AND id=$2", [identity(request).ownerId, taskId])).rows[0];
      if (!task) throw missing();
      const rows = await this.hasLegacy("research_entities") ? (await this.pool.query("SELECT id,kind,payload FROM research_entities WHERE task_id=$1 ORDER BY kind,id", [taskId])).rows : [];
      if (format === "json") return reply.type("application/json; charset=utf-8").header("Content-Disposition", 'attachment; filename="legacy-research.json"').send({ task: publicLegacy(task.payload), entities: rows.map(entity) });
      return reply.type("text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="legacy-evidence.csv"').send(stringify(rows.filter(row => row.kind === "evidence").map(row => ({ id: row.id, ...publicLegacy(row.payload) })), {
        ...csvOptions, columns: ["id", "title", "publisher", "publishedAt", "retrievedAt", "url", "sourceGroup", "content"],
      }));
    });
    api.get("/legacy/research/:taskId/entities/:entityId", async request => {
      const { taskId, entityId } = z.object({ taskId: Id, entityId: Id }).parse(request.params);
      if (!await this.hasLegacy("research_entities")) throw missing();
      const row = (await this.pool.query(`SELECT e.id,e.kind,e.payload FROM research_entities e JOIN research_tasks t ON t.id=e.task_id
        WHERE t.owner_id=$1 AND t.id=$2 AND e.id=$3`, [identity(request).ownerId, taskId, entityId])).rows[0];
      if (!row) throw missing();
      return entity(row);
    });
    api.get("/legacy/research/:taskId/figures/:figureId", async (request, reply) => {
      const { taskId, figureId } = z.object({ taskId: Id, figureId: Id }).parse(request.params);
      if (!await this.hasLegacy("research_figure_images")) throw missing();
      const row = (await this.pool.query(`SELECT f.png FROM research_figure_images f JOIN research_tasks t ON t.id=f.task_id
        WHERE t.owner_id=$1 AND t.id=$2 AND f.figure_id=$3`, [identity(request).ownerId, taskId, figureId])).rows[0];
      if (!row) throw missing();
      return reply.type("image/png").header("Content-Disposition", 'inline; filename="figure.png"').send(row.png);
    });
  }
}
