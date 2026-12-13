import test from "node:test";
import assert from "node:assert/strict";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SavedResearchResultSchema } from "@consensus/web-contracts";
import { createSaveNoteTool } from "../../src/tools/save-note.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { defaultResearchLimits } from "../../src/research/limits.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { researchDocuments } from "../../src/web/results.js";
import { createSession } from "../../src/agent.js";
import { modelServer, selection } from "../fixtures/model-server.js";
import { exportResearch } from "../../src/web/exports.js";
import type { ResearchResults } from "@consensus/web-contracts";

function note(workspace: ResearchWorkspace, params: Record<string, unknown>) {
  const tool: ToolDefinition = createSaveNoteTool(() => workspace);
  return tool.execute("result-test", params, undefined, undefined, {} as Parameters<ToolDefinition["execute"]>[4]);
}
test("成果使用现有保存工具，真实材料引用和结构化记录可随会话恢复", async () => {
  const workspace = new ResearchWorkspace();
  workspace.add({kind:"source",title:"原始记录",text:"记录了明确的公开观点。"});
  const result = {kind:"report",claims:[{id:"claim-1",actor:"发布机构",subject:"研究命题",statement:"公开观点",stance:"supports",evidenceIds:["m1"]}],
    consensus:{question:"研究问题",summary:"公开观点",evidenceIds:["m1"],positions:[{subject:"研究命题",label:"公开观点",stance:"supports",actors:["发布机构"],claimIds:["claim-1"]}]}};
  await note(workspace,{title:"正式研究报告",content:"# 研究结果\n\n公开观点 m1:L1",result});
  const snapshot=workspace.exportState(), restored=new ResearchWorkspace(workspace.scope);
  restored.restoreState(snapshot);
  assert.deepEqual(restored.get("m2").result,result);
  assert.deepEqual(restored.get("m2").references,["m1"]);
  const projected=researchDocuments([{id:"last",role:"assistant",finished:true,blocks:[{index:0,channel:"text",text:"还需要明确研究时间吗？"}]}],restored);
  assert.equal(projected.documents[0]?.role,"response");
  assert.equal(projected.documents[0]?.version,undefined);
  assert.equal(projected.documents[1]?.role,"report");
  assert.equal(projected.documents[1]?.version,1);
  assert.deepEqual(projected.documents[1]?.result,result);
});
test("拒绝不存在的材料、未关联命题和缺失的结构化字段", async () => {
  const workspace=new ResearchWorkspace();
  const hypothesis={title:"判断",statement:"需要验证",evidenceIds:["m99"]};
  await assert.rejects(note(workspace,{title:"错误",content:"正文",result:{kind:"hypothesis",hypotheses:[hypothesis]}}),/MATERIAL_NOT_FOUND/);
  assert.equal(SavedResearchResultSchema.safeParse({kind:"questions"}).success,false);
  assert.equal(SavedResearchResultSchema.safeParse({kind:"hypothesis",hypotheses:[]}).success,false);
  await assert.rejects(note(workspace,{title:"错误",content:"正文",result:{kind:"consensus",consensus:{question:"命题",summary:"摘要",evidenceIds:[],positions:[{subject:"主题",label:"观点",stance:"uncertain",actors:[],claimIds:["absent"]}]}}}),/RESULT_INVALID/);
  assert.equal(workspace.exportState().materials.length,0);
});
test("结构化成果占用原材料预算，不能通过元数据绕过容量", async () => {
  const workspace=new ResearchWorkspace(undefined,new MemoryFileStore(),{...defaultResearchLimits,maxTextBytes:100});
  await assert.rejects(note(workspace,{title:"报告",content:"正文",result:{kind:"report",summary:"说明".repeat(100)}}),/WORKSPACE_FULL/);
  assert.equal(workspace.exportState().materials.length,0);
});
test("独立加粗标题可进入分区，普通澄清不被识别为报告，代码块不影响章节", () => {
  const messages=[{id:"reply",role:"assistant" as const,finished:true,blocks:[{index:0,channel:"text" as const,text:"请明确你希望研究的地区。"}]},
    {id:"report",role:"assistant" as const,finished:true,blocks:[{index:0,channel:"text" as const,text:"**共识与分歧**\n\n已记录观点。\n\n**验证方向**\n\n继续核查。\n\n```md\n## 核查\n```"}]}];
  const value=researchDocuments(messages,new ResearchWorkspace());
  assert.deepEqual(value.sections.map(item=>item.category),["consensus","hypotheses"]);
  assert.deepEqual(value.documents.map(item=>item.role),["response","report"]);
});
test("交互成果不成为报告版本，问题和计划的编号必须唯一", async () => {
  const questions={title:"需要明确的范围",questions:[{id:"scope",prompt:"选择范围",options:[{label:"全球"}]}]};
  assert.equal(SavedResearchResultSchema.safeParse({kind:"questions",questions:{...questions,questions:[...questions.questions,...questions.questions]}}).success,false);
  assert.equal(SavedResearchResultSchema.safeParse({kind:"questions",questions:{title:"范围",questions:[{id:"question",prompt:"   ",options:[]}]}}).success,false);
  assert.equal(SavedResearchResultSchema.safeParse({kind:"plan",plan:{title:"计划",objective:"  ",scope:"范围",steps:[{id:"step",title:"步骤",description:"工作内容"}],deliverables:["报告"],constraints:[]}}).success,false);
  const workspace=new ResearchWorkspace();
  await note(workspace,{title:questions.title,content:"请确认研究范围。",result:{kind:"questions",questions}});
  const value=researchDocuments([],workspace);
  assert.equal(value.documents[0]?.role,"response");
  assert.equal(value.documents[0]?.version,undefined);
});

test("官方 Pi 工具参数检查与结构化成果校验协同运行，失败后仍可修正保存", async () => {
  const server=modelServer();
  server.toolCalls.push(
    {name:"save_note",args:{title:"错误种类",content:"正文",result:{kind:"unsupported"}}},
    {name:"save_note",args:{title:"缺少问题",content:"正文",result:{kind:"questions"}}},
    {name:"save_note",args:{title:"研究范围",content:"需要明确范围。",result:{kind:"questions",questions:{title:"资料范围",questions:[{id:"range",prompt:"请选择范围",options:[{label:"公开资料"}]}]}}}},
    {name:"save_note",args:{title:"正式研究",content:"# 研究报告\n\n研究结果依据 m1。",result:{kind:"report"},references:["m1"]}},
  );
  const session=await createSession(selection(),{network:server.network});
  try {
    await session.prompt("检查成果保存参数，并根据错误修正。");
    const records=session.messages.filter(message=>message.role==="toolResult");
    assert.deepEqual(records.map(message=>message.isError),[true,true,false,false]);
    assert.match(JSON.stringify(records[3]?.content),/m2/);
  } finally { session.dispose(); }
});

test("默认导出正式报告，指定版本可导出笔记和普通回复，保留统一材料索引", async () => {
  const workspace=new ResearchWorkspace();
  workspace.add({kind:"source",title:"真实来源",text:"来源原文",url:"https://example.com/source"});
  await note(workspace,{title:"正式研究",content:"正式报告正文",result:{kind:"report"},references:["m1"]});
  const messages=[{id:"m2",role:"assistant" as const,finished:true,timestamp:Date.now()+1000,blocks:[{index:0,channel:"text" as const,text:"还需要其他信息吗？"}]}];
  const results:ResearchResults={sessionId:"test",context:{},model:{source:"trial",providerId:"test",modelId:"test"},run:null,messages,tools:[],materials:[],...researchDocuments(messages,workspace)};
  assert.match(exportResearch(results,workspace,"markdown").body,/正式报告正文/);
  assert.doesNotMatch(exportResearch(results,workspace,"markdown").body,/还需要其他信息/);
  assert.match(exportResearch(results,workspace,"markdown",undefined,"material:m2").body,/材料索引[\s\S]*真实来源/);
  assert.match(exportResearch(results,workspace,"markdown","m2").body,/还需要其他信息/);
  assert.throws(()=>exportResearch(results,workspace,"markdown",undefined,"material:m99"),/选定的结果版本不存在/);
  assert.throws(()=>exportResearch({...results,documents:results.documents.filter(item=>item.role==="response")},workspace,"markdown"),/尚无可导出的正式研究报告/);
});
