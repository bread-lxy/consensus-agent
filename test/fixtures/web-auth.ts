import type { FastifyRequest } from "fastify";
import { ownerA } from "./model-server.js";

// 仅供自动化测试加载；不属于 src/ 或生产构建产物。
export function authenticate(request: FastifyRequest) {
  return request.headers.authorization === "Bearer boot-test" ? { ownerId: ownerA } : null;
}
