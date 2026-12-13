import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ResearchResults } from "@consensus/web-client";
import { ConsensusView } from "../src/ConsensusView";
import { HypothesesView, RevisionsView } from "../src/ResearchViews";
import { Markdown, ResultSession } from "../src/result-components";
import { isReport, projectResults } from "../src/result-model";
import { Overview } from "../src/ResearchArtifacts";

afterEach(cleanup);
test("材料标注和调查记录不会替换最新成果卡或增加报告版本", () => {
  const value = results();
  value.documents.push({ id: "material:m3", materialId: "m3", kind: "note", role: "record", title: "核查记录", markdown: "记录正文", result: { kind: "record", materialAnnotations: [{ materialId: "m1", publisher: "真实机构" }] } });
  const projected = projectResults(value, "研究");
  expect(projected.conversation.deliveries.map(item => item.id)).toEqual(["material:m2"]);
  expect(projected.bundle.task.reportMarkdown).toBe("已完成的研究正文");
});
test("旧无role回答和仅有报告字样的回复不计入正式成果", () => {
  const value = results();
  value.documents = [{ id: "answer:legacy", kind: "answer", title: "研究报告", markdown: "完整普通回答" }, { id: "answer:label", kind: "answer", role: "report", title: "计划", markdown: "研究计划" }];
  expect(value.documents.map(isReport)).toEqual([false, false]);
  const { bundle, conversation } = projectResults(value, "研究");
  expect(bundle.task.reportMarkdown).toBe(""); expect(conversation.deliveries).toEqual([]);
});
test("总览仅把真实来源计入已引用证据，计算与笔记引用不增加证据数量", () => {
  const value = results();
  value.materials.push({ ...value.materials[0], material_id: "m3", kind: "calculation", title: "计算" }, { ...value.materials[0], material_id: "m4", kind: "note", title: "笔记" }, { ...value.materials[0], material_id: "m5", title: "尚未引用来源" });
  value.documents[0].markdown = "报告引用 m1、m3、m4。";
  value.documents[0].result!.materialAnnotations = [{ materialId: "m5", purpose: "sampling" }];
  const { bundle, conversation } = projectResults(value, "研究");
  render(<Overview bundle={bundle} conversation={conversation} open={vi.fn()} />);
  expect(screen.getByText(/2 条证据 · 0 个已记录发布者 · 1 条已引用 · 1 条已保存未引用/)).toBeTruthy();
});
function results(): ResearchResults {
  return {sessionId:"session",context:{},model:{source:"trial",providerId:"test",modelId:"test"},run:null,messages:[],tools:[],sections:[],
    materials:[{material_id:"m1",kind:"source",title:"原始证据",indexed_text:"full",total_lines:1}],
    documents:[{id:"material:m2",materialId:"m2",kind:"note",role:"report",title:"正式研究",markdown:"已完成的研究正文",version:1,result:{kind:"report",
      claims:[{id:"claim",actor:"机构甲",subject:"同一命题",statement:"原始判断",stance:"supports",evidenceIds:["m1"],quote:"来源原句"}],
      consensus:{question:"研究问题",summary:"记录中的看法",evidenceIds:["m1"],positions:[{subject:"同一命题",label:"支持观点",stance:"supports",actors:["机构甲","机构甲"],claimIds:["claim"]},{subject:"同一命题",label:"不确定观点",stance:"uncertain",actors:["机构乙"],claimIds:[]}]},
      hypotheses:[{title:"需要检验的判断",statement:"暂未确定",evidenceIds:["m1"]}],
      assessment:{dimensions:[{key:"source",label:"来源充分性",score:null,reason:"待补充材料"}],findings:[],criteria:[],suggestedActions:[]}}},
      {id:"answer:follow-up",messageId:"follow-up",kind:"answer",role:"response",title:"普通追问",markdown:"还需要补充哪些范围？"}]};
}
test("正式成果保留原组件的命题、立场分布、原句和引用，主体按实际记录去重", async () => {
  const open=vi.fn(),user=userEvent.setup(), {bundle,conversation}=projectResults(results(),"研究");
  expect(bundle.task.reportMarkdown).toBe("已完成的研究正文");
  expect(conversation.deliveries.map(item=>item.id)).toEqual(["material:m2"]);
  render(<ConsensusView bundle={bundle} openEvidence={open} />);
  const subject=screen.getByRole("region",{name:"同一命题"});
  expect(within(subject).getByText("已记录主体：2 个")).toBeTruthy();
  expect(within(subject).getAllByText("1 个（50%）")).toHaveLength(2);
  await user.click(screen.getByText("机构甲：原始判断"));
  expect(screen.getByText("来源原句")).toBeTruthy();
  await user.click(within(subject).getByRole("button",{name:"证据 1"}));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({id:"m1",title:"原始证据"}));
});
test("旧假设和核查页面保留字段，缺失概率、时间、评分不会伪造", () => {
  const {bundle}=projectResults(results(),"研究"), open=vi.fn();
  const view=render(<HypothesesView bundle={bundle} openEvidence={open} />);
  expect(screen.getByText("未给出概率")).toBeTruthy();
  expect(screen.getByText("证伪条件").nextElementSibling?.textContent).toBe("未提供");
  expect(screen.getByText("验证日期").nextElementSibling?.textContent).toBe("未提供");
  view.rerender(<RevisionsView bundle={bundle} openEvidence={open} />);
  expect(screen.getByText("未提供完整评分")).toBeTruthy();
  expect(screen.getByText("未评分")).toBeTruthy();
  expect(screen.getAllByText("Agent 自查")).toHaveLength(2);
  expect(screen.queryByRole("meter")).toBeNull();
  expect(screen.queryByText("独立评审")).toBeNull();
});
test("旧成果组件通过适配层保留 Pi 材料行号，包括计算与笔记引用", async () => {
  const open=vi.fn(), user=userEvent.setup();
  render(<ResultSession value={{sessionId:"session",openMaterial:open}}><Markdown text="查看计算 m7:L19 和笔记 m8:L2。" evidence={[]} /></ResultSession>);
  await user.click(screen.getByRole("button",{name:"m7:L19"}));
  expect(open).toHaveBeenCalledWith("m7",19);
  await user.click(screen.getByRole("button",{name:"m8:L2"}));
  expect(open).toHaveBeenLastCalledWith("m8",2);
});
