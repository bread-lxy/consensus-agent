import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Repository } from "./db/repository.js";
import { sessions, users } from "./db/schema.js";

const scrypt = promisify(scryptCallback);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const Username = z
  .string()
  .transform((value) => value.normalize("NFKC").trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(32)
      .regex(
        /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.-]*$/u,
        "用户名可使用中文、字母、数字、下划线、句点和连字符",
      ),
  );
export interface Account {
  id: string;
  username: string | null;
  legacy: boolean;
}
const publicAccount = (user: typeof users.$inferSelect): Account => ({
  id: user.id,
  username: user.username,
  legacy: user.legacy,
});
const conflict = () =>
  Object.assign(new Error("用户名已被使用，请选择其他用户名"), {
    statusCode: 409,
  });
const tokenFrom = (request: FastifyRequest) =>
  request.headers.authorization?.startsWith("Bearer ")
    ? request.headers.authorization.slice(7)
    : request.cookies.consensus_session;

export class Auth {
  constructor(
    private repo: Repository,
    private secureCookies = false,
  ) {}

  async configured() {
    return (
      (await this.repo.db.select({ id: users.id }).from(users).limit(1))
        .length > 0
    );
  }
  async legacyAvailable() {
    return (
      (
        await this.repo.db
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.legacy, true), isNull(users.username)))
          .limit(1)
      ).length > 0
    );
  }
  async register(username: string, password: string) {
    const name = Username.parse(username);
    const salt = randomBytes(16).toString("hex");
    const derived = (await scrypt(password, salt, 64)) as Buffer;
    const [user] = await this.repo.db
      .insert(users)
      .values({
        username: name,
        normalizedUsername: name.toLowerCase(),
        passwordSalt: salt,
        passwordHash: derived.toString("hex"),
      })
      .onConflictDoNothing()
      .returning();
    if (!user) throw conflict();
    return publicAccount(user);
  }
  private async matches(password: string, user?: typeof users.$inferSelect) {
    // Spend the same password derivation work for an unknown username.
    const actual = (await scrypt(
      password,
      user?.passwordSalt ?? "unknown-account",
      64,
    )) as Buffer;
    const expected = user
      ? Buffer.from(user.passwordHash, "hex")
      : Buffer.alloc(64);
    return (
      actual.length === expected.length &&
      timingSafeEqual(actual, expected) &&
      Boolean(user)
    );
  }
  async verify(username: string, password: string) {
    const [user] = await this.repo.db
      .select()
      .from(users)
      .where(
        eq(users.normalizedUsername, Username.parse(username).toLowerCase()),
      );
    return (await this.matches(password, user)) && user
      ? publicAccount(user)
      : null;
  }
  async claimLegacy(username: string, password: string) {
    const name = Username.parse(username);
    const [legacy] = await this.repo.db
      .select()
      .from(users)
      .where(and(eq(users.legacy, true), isNull(users.username)));
    if (!(await this.matches(password, legacy)) || !legacy)
      throw Object.assign(new Error("原工作区密码不正确，或账号已完成设置"), {
        statusCode: 401,
      });
    // A concurrent claim must not rename an account that has already been claimed.
    try {
      const [user] = await this.repo.db
        .update(users)
        .set({ username: name, normalizedUsername: name.toLowerCase() })
        .where(and(eq(users.id, legacy.id), isNull(users.username)))
        .returning();
      if (!user)
        throw Object.assign(new Error("账号已完成设置，请使用用户名登录"), {
          statusCode: 409,
        });
      return publicAccount(user);
    } catch (error) {
      const code = error as { code?: string; cause?: { code?: string } };
      if (code.code === "23505" || code.cause?.code === "23505")
        throw conflict();
      throw error;
    }
  }
  async issue(reply: FastifyReply, userId: string, setCookie = true) {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 7 * 86400000);
    await this.repo.db
      .insert(sessions)
      .values({ hash: hash(token), expiresAt, userId });
    reply.header("Cache-Control", "no-store");
    if (setCookie)
      reply.setCookie("consensus_session", token, {
        path: "/",
        httpOnly: true,
        sameSite: "strict",
        secure: this.secureCookies,
        expires: expiresAt,
      });
    return token;
  }
  async user(request: FastifyRequest) {
    const token = tokenFrom(request);
    if (!token) return null;
    const [row] = await this.repo.db
      .select({ user: users })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(
        and(eq(sessions.hash, hash(token)), gt(sessions.expiresAt, new Date())),
      );
    return row ? publicAccount(row.user) : null;
  }
  async valid(request: FastifyRequest) {
    return Boolean(await this.user(request));
  }
  async logout(request: FastifyRequest, reply: FastifyReply) {
    const token = tokenFrom(request);
    if (token)
      await this.repo.db.delete(sessions).where(eq(sessions.hash, hash(token)));
    reply
      .header("Cache-Control", "no-store")
      .clearCookie("consensus_session", { path: "/" });
  }
}
