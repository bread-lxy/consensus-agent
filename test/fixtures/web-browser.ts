import { setTimeout } from "node:timers/promises";
import { productFixture } from "./web-product.js";
import { draft } from "./model-server.js";

const fixture = await productFixture();
const user = await fixture.accounts.register("browser-test", "browser-test-password");
const connection = await fixture.models.saveConnection(user.id, draft);
await fixture.models.setDefaultConnection(user.id, connection.id);
const send = fixture.server.network.send!;
fixture.server.network.send = async (request, addresses) => { await setTimeout(1800, undefined, { signal: request.signal }); return send(request, addresses); };
fixture.server.toolCalls.push({ name: "save_note", args: { title: "浏览器验证笔记", content: "已通过真实 Pi 工具保存。" } });
console.log(await fixture.app.listen({ port: 3001, host: "127.0.0.1" }));
const close = async () => { await fixture.close(); process.exit(0); };
process.once("SIGINT", close); process.once("SIGTERM", close);
