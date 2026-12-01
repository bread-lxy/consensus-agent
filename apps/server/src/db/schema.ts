import type { ResearchTask, StrategyVersion } from "@consensus/contracts";
import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
export const tasks = pgTable("research_tasks", {
  id: uuid("id").primaryKey(),
  ownerId: uuid("owner_id").references(() => users.id, { onDelete: "cascade" }),
  payload: jsonb("payload").$type<ResearchTask>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
export const entities = pgTable(
  "research_entities",
  {
    id: uuid("id").primaryKey(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull(),
  },
  (t) => [
    index("entity_task_kind_idx").on(t.taskId, t.kind),
    unique("entity_id_task_unique").on(t.id, t.taskId),
  ],
);
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});
export const figureImages = pgTable(
  "research_figure_images",
  {
    figureId: uuid("figure_id").primaryKey(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    png: bytea("png").notNull(),
  },
  (t) => [
    foreignKey({
      name: "figure_image_entity_fk",
      columns: [t.figureId, t.taskId],
      foreignColumns: [entities.id, entities.taskId],
    }).onDelete("cascade"),
    index("figure_images_task_idx").on(t.taskId),
    check(
      "figure_image_size",
      sql`octet_length(${t.png}) BETWEEN 8 AND 8388608`,
    ),
  ],
);
export const events = pgTable(
  "research_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("events_task_id_idx").on(t.taskId, t.id)],
);
export const strategies = pgTable("strategy_versions", {
  id: text("id").primaryKey(),
  payload: jsonb("payload").$type<StrategyVersion>().notNull(),
});
export const settings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});
export const users = pgTable("app_users", {
  id: uuid("id").primaryKey().defaultRandom(),
  username: text("username"),
  normalizedUsername: text("normalized_username").unique(),
  passwordSalt: text("password_salt").notNull(),
  passwordHash: text("password_hash").notNull(),
  legacy: boolean("legacy").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
export const sessions = pgTable("app_sessions", {
  hash: text("hash").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * Per-account model connections. The API key is stored in encryptedApiKey and
 * is deliberately absent from the public contract and all browser responses.
 * Provider ids stay text because legacy custom_* ids are migrated unchanged.
 */
export const modelProviders = pgTable(
  "model_providers",
  {
    id: text("id").primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    protocol: text("protocol").notNull(),
    baseUrl: text("base_url").notNull(),
    fullUrl: boolean("full_url").notNull().default(false),
    modelId: text("model_id").notNull(),
    displayName: text("display_name").notNull(),
    encryptedApiKey: text("encrypted_api_key").notNull(),
    configuration: jsonb("configuration")
      .$type<{
        adapter?: import("@consensus/contracts").ModelAdapter;
        profile?: import("@consensus/contracts").ModelProfile;
        verification?: import("@consensus/contracts").ModelVerification;
      }>()
      .notNull()
      .default({}),
    enabled: boolean("enabled").notNull().default(true),
    status: text("status").notNull().default("verification_failed"),
    capabilities: jsonb("capabilities")
      .$type<{
        streaming: boolean;
        toolCalling: boolean;
        longContext: boolean;
        vision: boolean;
        reasoning: boolean;
      }>()
      .notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("model_providers_owner_idx").on(t.ownerId, t.updatedAt)],
);
