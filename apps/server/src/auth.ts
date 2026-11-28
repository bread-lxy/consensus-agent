import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { and, eq, gt } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Repository } from "./db/repository.js";
import { sessions } from "./db/schema.js";

const scrypt = promisify(scryptCallback);
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
type Credentials = { salt: string; hash: string };
export class Auth {
  constructor(
    private repo: Repository,
    private secureCookies = false,
  ) {}
  async configured() {
    return Boolean(await this.repo.getSetting<Credentials>("owner"));
  }
  async setup(password: string) {
    const salt = randomBytes(16).toString("hex");
    const derived = (await scrypt(password, salt, 64)) as Buffer;
    const result = await this.repo.pool.query(
      "INSERT INTO app_settings(key,value) VALUES ('owner',$1) ON CONFLICT DO NOTHING RETURNING key",
      [JSON.stringify({ salt, hash: derived.toString("hex") })],
    );
    if (!result.rowCount) throw new Error("账号已完成设置");
  }
  async verify(password: string) {
    const credentials = await this.repo.getSetting<Credentials>("owner");
    if (!credentials) return false;
    const actual = (await scrypt(password, credentials.salt, 64)) as Buffer;
    const expected = Buffer.from(credentials.hash, "hex");
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  }
  async issue(reply: FastifyReply, setCookie = true) {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 7 * 86400000);
    await this.repo.db
      .insert(sessions)
      .values({ hash: hash(token), expiresAt });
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
  async valid(request: FastifyRequest) {
    const token = request.headers.authorization?.startsWith("Bearer ")
      ? request.headers.authorization.slice(7)
      : request.cookies.consensus_session;
    if (!token) return false;
    const [row] = await this.repo.db
      .select()
      .from(sessions)
      .where(
        and(eq(sessions.hash, hash(token)), gt(sessions.expiresAt, new Date())),
      );
    return Boolean(row);
  }
  async logout(request: FastifyRequest, reply: FastifyReply) {
    const token = request.headers.authorization?.startsWith("Bearer ")
      ? request.headers.authorization.slice(7)
      : request.cookies.consensus_session;
    if (token)
      await this.repo.db.delete(sessions).where(eq(sessions.hash, hash(token)));
    reply.clearCookie("consensus_session", { path: "/" });
  }
}
