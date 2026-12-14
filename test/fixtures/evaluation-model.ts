import { setTimeout } from "node:timers/promises";
import { missing } from "../../src/evaluation/grading.js";
import type { modelServer } from "./model-server.js";

// 替换外部模型的 HTTP 响应。题目、Pi 会话、工具调用、评测、计数和持久化都走产品实现。
export function evaluationModel(server: ReturnType<typeof modelServer>, delay = 0) {
  const send = server.network.send!;
  const options = { invalid: false, wait: delay };
  server.network.send = async (request, addresses) => {
    const body = request.method === "POST" ? await request.clone().text() : "";
    if (!body.includes("present_discussion") && !body.includes("独立行研评审员")) return send(request, addresses);
    const data = JSON.parse(body);
    await setTimeout(options.wait, undefined, { signal: request.signal });
    if (body.includes("独立行研评审员")) {
      const content = data.messages.at(-1).content;
      const packet = JSON.parse(typeof content === "string" ? content : content[0].text);
      const grade = missing(Object.keys(packet.items));
      const improved = JSON.stringify(packet.response).includes("行业口径");
      for (const [id, item] of Object.entries(grade.items)) {
        item.pass = improved || !["B3", "B5"].includes(id);
        item.reason = item.pass ? "引用材料 m1，说明了适用范围。" : "未说明不同来源的分歧。";
      }
      grade.review = "";
      grade.claims = { total: 2, supported: 2 };
      grade.assertsConsensus = true;
      server.state.answer = options.invalid ? "invalid" : JSON.stringify(grade);
    } else {
      const scope = data.model === "second" ? "行业口径" : "统计对象";
      server.toolCalls.push({ name: "present_discussion", args: { kind: "focus", summary: "核查材料 m1 的" + scope + "及增长率。",
        options: [{ id: "a", label: "来源差异", description: "比较原始公告与转载。", recommended: true, evidenceIds: ["m1"] }] } });
    }
    try { return await send(request, addresses); } finally { server.state.answer = ""; }
  };
  return options;
}
