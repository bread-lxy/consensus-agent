import { createHash, randomBytes, scrypt as derive, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Pool } from "pg";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { WebError } from "./errors.js";
import type { Account, AccountSession } from "@consensus/web-contracts";

const scrypt = promisify(derive);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const Username = z.string().transform(value => value.normalize("NFKC").trim())
  .pipe(z.string().min(1).max(32).regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.-]*$/u));
const Credentials = z.strictObject({ username: Username, password: z.string().min(12).max(128), transport: z.enum(["bearer", "cookie"]).optional() });
interface UserRow { id: string; username: string | null; legacy: boolean; password_salt: string; password_hash: string }
const publicUser = ({ id, username, legacy }: UserRow): Account => ({ id, username, legacy });
const tokenFrom = (request: FastifyRequest) => request.headers.authorization?.startsWith("Bearer ")
  ? request.headers.authorization.slice(7) : request.cookies?.consensus_session;

/** 沿用主分支 scrypt 密码和 SHA-256 令牌格式，认证只返回稳定账户 UUID。 */
export class AccountService {
  constructor(readonly pool: Pool, private readonly secureCookies = true) {}
  async user(request: FastifyRequest): Promise<Account | null> {
    const token = tokenFrom(request);
    if (!token || token.length > 256) return null;
    const row = (await this.pool.query<UserRow>(`SELECT u.id,u.username,u.legacy FROM app_users u
      JOIN app_sessions s ON s.user_id=u.id WHERE s.hash=$1 AND s.expires_at>now()`, [digest(token)])).rows[0];
    return row ? publicUser(row) : null;
  }
  async session(request: FastifyRequest): Promise<AccountSession> {
    const user = await this.user(request);
    const row = (await this.pool.query("SELECT EXISTS(SELECT 1 FROM app_users) AS configured, EXISTS(SELECT 1 FROM app_users WHERE legacy AND username IS NULL) AS legacy")).rows[0];
    return { authenticated: Boolean(user), user, setupRequired: !row.configured, legacyAvailable: row.legacy };
  }
  private async matches(password: string, row?: UserRow) {
    const actual = await scrypt(password, row?.password_salt ?? "unknown-account", 64) as Buffer;
    const expected = row ? Buffer.from(row.password_hash, "hex") : Buffer.alloc(64);
    return actual.length === expected.length && timingSafeEqual(actual, expected) && Boolean(row);
  }
  async login(username: string, password: string) {
    const row = (await this.pool.query<UserRow>("SELECT * FROM app_users WHERE normalized_username=$1", [Username.parse(username).toLowerCase()])).rows[0];
    if (!await this.matches(password, row)) throw new WebError("INVALID_CREDENTIALS", "用户名或密码不正确。", 401);
    return publicUser(row!);
  }
  async register(username: string, password: string) {
    const name = Username.parse(username), salt = randomBytes(16).toString("hex"), hash = await scrypt(password, salt, 64) as Buffer;
    const row = (await this.pool.query<UserRow>(`INSERT INTO app_users(username,normalized_username,password_salt,password_hash)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *`, [name, name.toLowerCase(), salt, hash.toString("hex")])).rows[0];
    if (!row) throw new WebError("USERNAME_EXISTS", "用户名已被使用。", 409);
    return publicUser(row);
  }
  async claim(username: string, password: string) {
    const row = (await this.pool.query<UserRow>("SELECT * FROM app_users WHERE legacy AND username IS NULL LIMIT 1")).rows[0];
    if (!await this.matches(password, row)) throw new WebError("INVALID_CREDENTIALS", "原工作区密码不正确，或账户已完成设置。", 401);
    try {
      const claimed = (await this.pool.query<UserRow>("UPDATE app_users SET username=$2,normalized_username=$3 WHERE id=$1 AND username IS NULL RETURNING *", [row!.id, username, username.toLowerCase()])).rows[0];
      if (!claimed) throw new WebError("ACCOUNT_CLAIMED", "账户已完成设置，请登录。", 409);
      return publicUser(claimed);
    } catch (error) { if ((error as { code?: string }).code === "23505") throw new WebError("USERNAME_EXISTS", "用户名已被使用。", 409); throw error; }
  }
  async issue(userId: string, reply: FastifyReply, useCookie: boolean) {
    const token = randomBytes(32).toString("base64url"), expires = new Date(Date.now() + 7 * 86400000);
    await this.pool.query("INSERT INTO app_sessions(hash,user_id,expires_at) VALUES($1,$2,$3)", [digest(token), userId, expires]);
    if (useCookie) reply.setCookie("consensus_session", token, { path: "/", httpOnly: true, sameSite: "strict", secure: this.secureCookies, expires });
    return token;
  }
  async routes(app: FastifyInstance) {
    await app.register(cookie);
    app.get("/api/session", request => this.session(request));
    await app.register(async auth => {
      await auth.register(rateLimit, { max: 8, timeWindow: 60_000 });
      for (const action of ["login", "register", "setup", "claim"] as const) auth.post(`/api/auth/${action}`, async (request, reply) => {
        const { username, password, transport } = Credentials.parse(request.body);
        const user = action === "login" ? await this.login(username, password) : action === "claim" ? await this.claim(username, password) : await this.register(username, password);
        const token = await this.issue(user.id, reply, transport !== "bearer");
        return { authenticated: true, user, ...(transport === "bearer" ? { token } : {}) };
      });
    });
    app.post("/api/auth/logout", async (request, reply) => {
      const token = tokenFrom(request);
      if (token) await this.pool.query("DELETE FROM app_sessions WHERE hash=$1", [digest(token)]);
      reply.clearCookie("consensus_session", { path: "/" });
      return { authenticated: false };
    });
    app.post("/api/auth/token", async (request, reply) => {
      const user = await this.user(request);
      if (!user) throw new WebError("UNAUTHORIZED", "请登录后访问。", 401);
      return { token: await this.issue(user.id, reply, false) };
    });
  }
}
