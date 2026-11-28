import type { ResearchTask, StrategyVersion } from "@consensus/contracts";
import {
  bigserial,
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
export const tasks = pgTable("research_tasks", {
  id: uuid("id").primaryKey(),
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
  (t) => [index("entity_task_kind_idx").on(t.taskId, t.kind)],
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
