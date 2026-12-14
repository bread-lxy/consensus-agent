import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { EventBody, StartResearchInput, WebEvent } from "@consensus/web-client";
import { NewResearch } from "../src/App";
import { Research } from "../src/research";
import { AccountContext } from "../src/account";
import { Markdown } from "../src/components";

const { client } = vi.hoisted(() => ({ client: { connections: vi.fn(), autoStatus: vi.fn(), startResearch: vi.fn(), sessionMetadata: vi.fn(), events: vi.fn(),
  chat: vi.fn(), materials: vi.fn(), updateSession: vi.fn(), cancel: vi.fn(), results: vi.fn(), notebook: vi.fn(), inputs: vi.fn(), submitInput: vi.fn(), changeInput: vi.fn(), material: vi.fn(), materialText: vi.fn(), download: vi.fn(), exportResearch: vi.fn(), resume: vi.fn(), compact: vi.fn(), decide: vi.fn() } }));
vi.mock("../src/api", () => ({ client, api: {} }));
const id = "10000000-0000-4000-8000-000000000001";
let queries: QueryClient;
let metadata: { sessionId: string; title: string; titleStatus: string; archived: boolean };

async function* stream(question?: string): AsyncGenerator<WebEvent> {
  const bodies: EventBody[] = [{ type: "snapshot", data: { phase: "begin", run: null } }];
  if (question) bodies.push(
    { type: "message.start", data: { messageId: "user", role: "user" } },
    { type: "message.delta", data: { messageId: "user", contentIndex: 0, channel: "text", delta: question } },
    { type: "message.end", data: { messageId: "user" } },
    { type: "tool.start", data: { id: "search", name: "search_web", status: "running" } },
    { type: "tool.end", data: { id: "search", name: "search_web", status: "completed", result: "已找到公开来源" } },
    { type: "message.start", data: { messageId: "answer", role: "assistant" } },
    { type: "message.delta", data: { messageId: "answer", contentIndex: 0, channel: "text", delta: "已经开始研究并取得公开证据。" } },
    { type: "message.end", data: { messageId: "answer" } },
  );
  bodies.push({ type: "snapshot", data: { phase: "end" } }, { type: "done", data: { status: "completed", run: null } });
  for (const [sequence, body] of bodies.entries()) yield { version: 1, sessionId: id, requestId: id, runId: null, streamId: id, sequence, snapshot: true, body };
}
function mount(path = "/new", accountId = id) {
  return render(<AccountContext value={{ id: accountId, username: "test", legacy: false }}><QueryClientProvider client={queries}><MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/new" element={<NewResearch />} /><Route path="/research/:sessionId" element={<Research />} />
  </Routes></MemoryRouter></QueryClientProvider></AccountContext>);
}
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  metadata = { sessionId: id, title: "自动生成的研究标题", titleStatus: "ready", archived: false };
  client.autoStatus.mockResolvedValue({ source: "trial", available: true, modelId: "test", message: "使用平台模型" });
  client.connections.mockResolvedValue([]); client.materials.mockResolvedValue({ matches: [], total: 0, next_offset: null });
  client.sessionMetadata.mockImplementation(async () => ({ ...metadata }));
  client.startResearch.mockImplementation(async (input: StartResearchInput) => {
    client.events.mockImplementation(() => stream(input.question)); return { sessionId: id, requestId: input.requestId };
  });
  client.events.mockImplementation(() => stream());
  client.inputs.mockResolvedValue([]);
  client.notebook.mockResolvedValue({ sessionId: id, version: 0, run: null, samplingPlans: [], work: null, propositions: [], investigations: [], sourceLinks: [], audits: [], calculations: [], searches: [], usage: null });
  client.results.mockResolvedValue({ sessionId: id, context: {}, model: { source: "personal", modelId: "test", providerId: "test" }, messages: [], tools: [], materials: [], documents: [], sections: [], run: null });
  client.chat.mockImplementation(input => stream(input.message));
});
afterEach(() => { cleanup(); queries.clear(); vi.unstubAllGlobals(); });

test("填写问题后直接开始，名称可以留空；会话显示首条消息、回答和工具结果", async () => {
  const user = userEvent.setup(); mount();
  await user.type(screen.getByLabelText("研究问题"), "研究 agent 的最新动态");
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  expect(await screen.findByText("已经开始研究并取得公开证据。")).toBeTruthy();
  expect(screen.getAllByText("研究 agent 的最新动态").length).toBeGreaterThan(0);
  expect(screen.getAllByText("搜索公开资料").length).toBeGreaterThan(0);
  expect(screen.getByRole("heading", { name: "自动生成的研究标题", level: 1 })).toBeTruthy();
  expect(client.startResearch).toHaveBeenCalledTimes(1);
  expect(client.startResearch.mock.calls[0][0]).toMatchObject({ question: "研究 agent 的最新动态", title: undefined, selection: { mode: "auto" } });
});

test("创建接口失败显示原因，再次提交保留请求编号；手动名称、范围与截止时间传入接口", async () => {
  const user = userEvent.setup(); mount();
  await user.type(screen.getByLabelText("研究问题"), "核查公开信息");
  await user.type(screen.getByLabelText("研究名称（可选）"), "我的研究名称");
  await user.type(screen.getByLabelText("研究范围"), "近期公开资料");
  fireEvent.change(screen.getByLabelText("信息截止时间（可选）"), { target: { value: "2026-12-12T08:30" } });
  await user.selectOptions(screen.getByLabelText("报告语言"), "en");
  client.startResearch.mockRejectedValueOnce(new Error("模型连接不可用，请检查设置"));
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  expect(await screen.findByText("模型连接不可用，请检查设置")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  await screen.findByText("已经开始研究并取得公开证据。");
  expect(client.startResearch.mock.calls[0][0]).toEqual(client.startResearch.mock.calls[1][0]);
  expect(client.startResearch.mock.calls[0][0]).toMatchObject({ title: "我的研究名称", context: { scope: "近期公开资料", informationCutoff: new Date("2026-12-12T08:30").toISOString(), outputPreference: "本次研究的回答和报告使用English。" } });
});

test("标题完成后页面自动刷新名称，已经创建的空会话可以直接开始", async () => {
  const user = userEvent.setup(); metadata.title = "研究一下 agent 的最新动态和发展"; metadata.titleStatus = "pending";
  mount(`/research/${id}`);
  expect(await screen.findByText("正在生成研究标题…")).toBeTruthy();
  metadata.titleStatus = "ready"; metadata.title = "Agent 近期进展";
  await waitFor(() => expect(screen.getByRole("heading", { name: "Agent 近期进展", level: 1 })).toBeTruthy(), { timeout: 3500 });
  await user.click(screen.getByRole("button", { name: "以当前名称作为问题开始研究" }));
  await screen.findByText("已经开始研究并取得公开证据。");
  expect(client.chat.mock.calls[0][0]).toMatchObject({ sessionId: id, message: "Agent 近期进展" });
});

test("结果版本、来源引用行号、导出与关联研究可从阅读区域完成", async () => {
  const user = userEvent.setup();
  const answer = (id: string, text: string) => ({ id, role: "assistant", finished: true, blocks: [{ index: 0, channel: "text", text }] });
  client.results.mockResolvedValue({ sessionId: id, context: { purpose: "核对证据" }, model: { source: "personal", modelId: "test", providerId: "test" }, messages: [answer("m1", "旧结论 m1:L42"), answer("m3", "最新结论")], documents: [{ id: "answer:m1", kind: "answer", title: "回答 1", messageId: "m1", markdown: "旧结论 m1:L42" }, { id: "answer:m3", kind: "answer", title: "回答 2", messageId: "m3", markdown: "最新结论" }], sections: [], materials: [{ material_id: "m1", kind: "source", title: "原始记录", url: "https://example.com/record" }], tools: [], run: null });
  client.material.mockResolvedValue({ title: "原始记录", citation: "m1:L42", lines: [{ line: 42, text: "引用所在原文" }], next_line: null, kind: "source", indexed_text: "full", published_at: "2026-12-10", retrieved_at: "2026-12-13" });
  client.materialText.mockResolvedValue("引用所在原文");
  client.exportResearch.mockResolvedValue(new Blob(["report"]));
  vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:test"; } static revokeObjectURL() {} });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  mount(`/research/${id}`);
  await user.click(await screen.findByRole("button", { name: "报告与版本", exact: true }));
  expect(screen.getByText("尚未保存正式报告或研究笔记，可在下方查看对话回答。")).toBeTruthy();
  expect(screen.queryByLabelText("结果与版本")).toBeNull();
  expect(screen.queryByRole("region", { name: "最新研究成果" })).toBeNull();
  await user.click(screen.getByText("对话回答与交互记录（不计入正式报告版本）"));
  await user.click(screen.getByRole("button", { name: "回答 2", exact: true }));
  expect(await screen.findByText("最新结论")).toBeTruthy();
  expect(screen.getByLabelText("结果与版本")).toHaveProperty("value", "answer:m3");
  await user.click(screen.getByRole("button", { name: "回答 1", exact: true }));
  await user.click(screen.getByRole("button", { name: "下载 Markdown" }));
  await waitFor(() => expect(client.exportResearch).toHaveBeenCalledWith(id, "markdown", "m1"));
  await user.click(screen.getByRole("button", { name: "m1:L42" }));
  expect((await screen.findAllByText(/引用所在原文/)).length).toBeGreaterThan(0);
  expect(client.material).toHaveBeenCalledWith(id, "m1", 42, 40, expect.any(AbortSignal));
  expect(screen.getByText(/2026.*12.*10/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "关闭材料" }));
  await user.click(screen.getByRole("button", { name: "结果", exact: true }));
  expect(await screen.findByText(/旧结论/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "新建关联研究" }));
  expect(await screen.findByLabelText("研究范围")).toHaveProperty("value", expect.stringContaining("旧结论"));
  click.mockRestore();
});

test("研究表单和消息草稿跨页面保留，并且隔离不同账户", async () => {
  const user = userEvent.setup(); let view = mount();
  await user.type(screen.getByLabelText("研究问题"), "保留的问题");
  view.unmount(); view = mount(); expect(screen.getByLabelText("研究问题")).toHaveProperty("value", "保留的问题");
  view.unmount(); view = mount("/new", "another-account"); expect(screen.getByLabelText("研究问题")).toHaveProperty("value", "");
  view.unmount(); view = mount(`/research/${id}`);
  fireEvent.change(screen.getByLabelText("研究消息"), { target: { value: "保留的补充要求" } }); view.unmount();
  view = mount(`/research/${id}`); expect(screen.getByLabelText("研究消息")).toHaveProperty("value", "保留的补充要求");
  view.unmount(); mount(`/research/${id}`, "another-account"); expect(screen.getByLabelText("研究消息")).toHaveProperty("value", "");
});

test("保存报告的版本切换与下载使用同一文档，后续短回复和普通笔记不覆盖最新成果", async () => {
  const user=userEvent.setup();
  client.results.mockResolvedValue({sessionId:id,context:{},model:{source:"trial",modelId:"mock",providerId:"test"},messages:[],tools:[],materials:[],sections:[],run:null,
    documents:[{id:"material:m1",materialId:"m1",kind:"note",role:"report",title:"正式报告第一版",markdown:"早期正式结论",version:1,result:{kind:"report"}},
      {id:"material:m2",materialId:"m2",kind:"note",role:"report",title:"正式报告第二版",markdown:"最新正式结论",version:2,result:{kind:"report"}},
      {id:"answer:m4",messageId:"m4",kind:"answer",role:"response",title:"补充回复",markdown:"是否还要进一步研究？"},
      {id:"material:m3",materialId:"m3",kind:"note",role:"note",title:"普通工作笔记",markdown:"内部研究记录"}]});
  client.exportResearch.mockResolvedValue(new Blob(["正式报告\n\n## 材料索引"]));
  vi.stubGlobal("URL",class extends URL {static createObjectURL(){return "blob:test";}static revokeObjectURL(){}});
  const click=vi.spyOn(HTMLAnchorElement.prototype,"click").mockImplementation(()=>{});
  mount(`/research/${id}`);
  const latest=await screen.findByRole("region",{name:"最新研究成果"});
  expect(within(latest).getByText("正式报告第二版")).toBeTruthy();
  expect(within(latest).queryByText("普通工作笔记")).toBeNull();
  await user.click(within(latest).getByRole("button"));
  expect(screen.getByLabelText("结果与版本")).toHaveProperty("value","material:m2");
  await user.selectOptions(screen.getByLabelText("结果与版本"),"material:m1");
  await user.click(screen.getByRole("button",{name:"下载 Markdown"}));
  await waitFor(()=>expect(client.exportResearch).toHaveBeenCalledWith(id,"markdown",undefined,"material:m1"));
  await user.click(within(screen.getByRole("navigation",{name:"研究结果分区"})).getByRole("button",{name:"主要观点与分歧"}));
  await user.click(within(latest).getByRole("button"));
  expect(screen.getByLabelText("结果与版本")).toHaveProperty("value","material:m2");
  click.mockRestore();
});

const running = { id: "run", prompt: "研究", startedAt: new Date().toISOString(), status: "running" as const, used: { modelRequests: 1, toolCalls: 0, calculations: 0 }, limits: {}, hardLimits: {} };
function frame(body: EventBody, sequence = 0, snapshot = false): WebEvent { return { version: 1, sessionId: id, requestId: id, runId: "run", streamId: id, sequence, snapshot, body }; }
test("运行中可以补充消息、选择顺序、撤回和提前处理，输入失败保留草稿", async () => {
  const user = userEvent.setup(); let queue: object[] = [];
  client.inputs.mockImplementation(async () => queue);
  client.events.mockImplementation(async function* (_id, _request, options) { yield frame({ type: "snapshot", data: { phase: "begin", run: running } }, 0, true); await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true })); });
  client.submitInput.mockRejectedValueOnce(new Error("暂时无法保存输入")).mockImplementation(async (_id, input) => { const value = { ...input, status: "queued", runId: "run", createdAt: new Date().toISOString() }; queue = [value]; return value; });
  client.changeInput.mockImplementation(async (_id, requestId, action) => { queue = []; return { requestId, status: action === "cancel" ? "cancelled" : "queued" }; });
  mount(`/research/${id}`); fireEvent.change(screen.getByLabelText("研究消息"), { target: { value: "补充一个来源" } });
  await user.selectOptions(screen.getByLabelText("处理顺序"), "followUp");
  await user.click(screen.getByRole("button", { name: "发送", exact: true }));
  expect(await screen.findByText("暂时无法保存输入")).toBeTruthy(); expect(screen.getByLabelText("研究消息")).toHaveProperty("value", "补充一个来源");
  await user.click(screen.getByRole("button", { name: "发送", exact: true }));
  await screen.findByRole("button", { name: "提前处理" });
  expect(client.submitInput.mock.calls[0][1]).toEqual(client.submitInput.mock.calls[1][1]);
  expect(screen.getByLabelText("研究消息")).toHaveProperty("value", "");
  await user.click(screen.getByRole("button", { name: "提前处理" }));
  await waitFor(() => expect(client.changeInput).toHaveBeenCalledWith(id, client.submitInput.mock.calls[1][1].requestId, "promote"));
  fireEvent.change(screen.getByLabelText("研究消息"), { target: { value: "撤回此消息" } }); await user.click(screen.getByRole("button", { name: "发送", exact: true }));
  await user.click(await screen.findByRole("button", { name: "撤回" }));
  await waitFor(() => expect(client.changeInput.mock.calls.at(-1)?.[2]).toBe("cancel"));
});

test("空闲研究中的结构化问卷通过 Pi 消息提交，恢复用户回答后不重复显示表单", async () => {
  const user=userEvent.setup();
  client.results.mockResolvedValue({sessionId:id,context:{},model:{source:"trial",providerId:"test",modelId:"mock"},messages:[],tools:[],materials:[],sections:[],run:null,
    documents:[{id:"material:m2",kind:"note",role:"response",title:"确认资料范围",markdown:"选择范围",result:{kind:"questions",questions:{title:"确认资料范围",questions:[{id:"range",prompt:"资料时间范围",options:[{label:"最近一年"}]}]}}}]});
  client.chat.mockImplementation(input=>stream(input.message));
  const view=mount(`/research/${id}`);
  const question=await screen.findByRole("region",{name:"确认资料范围"});
  await waitFor(()=>expect(screen.queryByRole("button",{name:"停止"})).toBeNull());
  await user.click(within(question).getByRole("button",{name:/最近一年/}));
  await waitFor(()=>expect(client.chat).toHaveBeenCalledTimes(1));
  expect(client.chat.mock.calls[0][0]).toMatchObject({sessionId:id,message:expect.stringContaining("[研究表单 material:m2]")});
  expect(client.chat.mock.calls[0][0].message).toContain("回答：最近一年");
  expect(client.submitInput).not.toHaveBeenCalled();
  await waitFor(()=>expect(screen.queryByRole("region",{name:"确认资料范围"})).toBeNull());
  view.unmount();
  client.events.mockImplementation(()=>stream(client.chat.mock.calls[0][0].message));
  mount(`/research/${id}`);
  await screen.findByText("已经开始研究并取得公开证据。");
  expect(screen.queryByRole("region",{name:"确认资料范围"})).toBeNull();
});

test("运行中的结构化计划保留旧编辑表单，确认后进入 Pi 输入队列", async () => {
  const user=userEvent.setup(); let queue:object[]=[];
  client.inputs.mockImplementation(async()=>queue);
  client.events.mockImplementation(async function*(_id,_request,options) {yield frame({type:"snapshot",data:{phase:"begin",run:running}},0,true);await new Promise(resolve=>options.signal.addEventListener("abort",resolve,{once:true}));});
  client.results.mockResolvedValue({sessionId:id,context:{},model:{source:"trial",providerId:"test",modelId:"mock"},messages:[],tools:[],materials:[],sections:[],run:running,
    documents:[{id:"material:m3",kind:"note",role:"response",title:"研究计划",markdown:"计划内容",result:{kind:"plan",plan:{title:"研究计划",objective:"核对公开材料",scope:"公开资料",steps:[{id:"step",title:"读取证据",description:"核对材料原文"}],deliverables:["来源记录"],constraints:[]}}}]});
  client.submitInput.mockImplementation(async(_id,input)=>{const value={...input,status:"queued",runId:"run",createdAt:new Date().toISOString()};queue=[value];return value;});
  mount(`/research/${id}`);
  await user.click(await screen.findByText("编辑计划 · 版本 1"));
  fireEvent.change(screen.getByLabelText("研究目标"), {target:{value:"核对最新公开材料"}});
  await user.click(screen.getByRole("button",{name:"确认计划并发送"}));
  await waitFor(()=>expect(client.submitInput).toHaveBeenCalledTimes(1));
  expect(client.submitInput.mock.calls[0]).toEqual([id,expect.objectContaining({message:expect.stringContaining("[研究表单 material:m3]"),priority:"steer"})]);
  expect(client.submitInput.mock.calls[0][1].message).toContain("核对最新公开材料");
  expect(client.chat).not.toHaveBeenCalled();
  await waitFor(()=>expect(screen.queryByText("编辑计划 · 版本 1")).toBeNull());
});

test("阅读早期内容时保持位置，工具完成后保留展开状态", async () => {
  const user = userEvent.setup(); let advance!: () => void;
  client.events.mockImplementation(async function* (_id, _request, options) {
    yield frame({ type: "snapshot", data: { phase: "begin", run: running } }, 0, true);
    yield frame({ type: "tool.start", data: { id: "tool", name: "search_web", status: "running" } }, 1);
    await new Promise<void>(resolve => { advance = resolve; });
    yield frame({ type: "tool.end", data: { id: "tool", name: "search_web", status: "completed", result: "取得来源" } }, 2);
    await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }));
  });
  const view = mount(`/research/${id}`); await screen.findByRole("button", { name: "搜索公开资料，进行中。点击查看详细事件" });
  const viewport = view.container.querySelector(".pi-messages") as HTMLDivElement;
  Object.defineProperties(viewport, { scrollHeight: { value: 1200 }, clientHeight: { value: 300 } }); viewport.scrollTop = 75; fireEvent.scroll(viewport);
  await act(async () => { advance(); });
  expect(await screen.findByText("取得来源")).toBeTruthy(); expect(viewport.scrollTop).toBe(75);
  expect(view.container.querySelector("#pi-tool-tool")).toHaveProperty("open", true);
  await user.click(screen.getByRole("button", { name: "查看最新进展" })); expect(viewport.scrollTop).toBe(1200);
});

test("正文引用可点击，代码与普通链接保持 Markdown 含义", async () => {
  const open = vi.fn(), user = userEvent.setup();
  render(<Markdown text={'依据 m2:L18-L20。`m3:L2` [已有链接 m4:L1](https://example.com)\n\n```text\nm5:L6\n```'} openMaterial={open} />);
  await user.click(screen.getByRole("button", { name: "m2:L18-L20" })); expect(open).toHaveBeenCalledWith("m2", 18);
  expect(screen.queryByRole("button", { name: "m3:L2" })).toBeNull();
  expect(within(screen.getByRole("link")).queryByRole("button")).toBeNull();
  expect(screen.queryByRole("button", { name: "m5:L6" })).toBeNull();
});

test("阅读区域更新时，已经按下的材料引用仍能完成点击", async () => {
  const open = vi.fn(), user = userEvent.setup();
  const view = render(<Markdown text="依据 m1:L2。" openMaterial={open} />);
  const target = screen.getByRole("button", { name: "m1:L2" });
  await user.pointer({ keys: "[MouseLeft>]", target });
  view.rerender(<Markdown text="依据 m1:L2。" openMaterial={open} />);
  await user.pointer({ keys: "[/MouseLeft]", target: screen.getByRole("button", { name: "m1:L2" }) });
  expect(open).toHaveBeenCalledWith("m1", 2);
});

test("结果总览恢复全部分区，来源文件不成为报告，章节和引用可打开完整版本", async () => {
  const user = userEvent.setup();
  const markdown = "## 共识与分歧\n已有证据支持这一观点。\n\n## 待验证判断\n需要进一步验证。\n\n## 核查与局限\n来源数量有限。";
  client.results.mockResolvedValue({ sessionId: id, context: {}, model: { source: "trial", modelId: "mock", providerId: "test" }, messages: [], tools: [], run: null,
    documents: [{ id: "answer:a", kind: "answer", title: "回答 1", markdown, messageId: "a" }],
    sections: [{ id: "s1", documentId: "answer:a", category: "consensus", title: "共识与分歧", markdown: "## 共识与分歧\n已有证据支持这一观点。", line: 1 }, { id: "s2", documentId: "answer:a", category: "hypotheses", title: "待验证判断", markdown: "需要进一步验证。", line: 4 }, { id: "s3", documentId: "answer:a", category: "revisions", title: "核查与局限", markdown: "来源数量有限。", line: 7 }],
    materials: [{ material_id: "m1", kind: "source", title: "网页来源", file: { mediaType: "text/markdown", name: "source.html" } }] });
  client.download.mockResolvedValue(new Blob(['<!DOCTYPE html><html><script>untrusted</script></html>']));
  client.material.mockResolvedValue({ title: "网页来源", kind: "source", citation: "m1:L1", lines: [{ line: 1, text: "已经提取的来源正文" }], next_line: null, indexed_text: "full" });
  client.materialText.mockResolvedValue("已经提取的来源正文");
  mount(`/research/${id}`);
  const navigation = await screen.findByRole("navigation", { name: "研究结果分区" });
  for (const name of ["研究总览", "报告与版本", "证据与来源", "主要观点与分歧", "待验证判断", "核查结果", "计算与文件"]) expect(within(navigation).getByRole("button", { name, exact: true })).toBeTruthy();
  await user.click(within(navigation).getByRole("button", { name: "主要观点与分歧" }));
  expect(await screen.findByText("已有证据支持这一观点。")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "引用并继续核查" }));
  expect(screen.getByLabelText("研究消息")).toHaveProperty("value", expect.stringContaining("answer:a，第 1 行"));
  await user.click(screen.getByRole("button", { name: "查看完整版本：回答 1" }));
  const versions = await screen.findByLabelText("结果与版本");
  expect(within(versions).getAllByRole("option")).toHaveLength(1);
  expect(within(versions).queryByText("网页来源")).toBeNull();
  await user.click(within(navigation).getByRole("button", { name: "证据与来源" }));
  await user.click(screen.getByRole("button", { name: /m1.*网页来源/ }));
  expect((await screen.findAllByText(/已经提取的来源正文/)).length).toBeGreaterThan(0);
  expect(client.download).not.toHaveBeenCalled(); expect(screen.queryByText(/DOCTYPE/)).toBeNull();
});

test("左侧节点图使用恢复的真实工具记录，点击节点打开对应结果", async () => {
  const portal = document.createElement("div"); portal.id = "sidebar-network"; document.body.append(portal);
  client.events.mockImplementation(() => stream("原研究问题"));
  try {
    mount(`/research/${id}`);
    const graph = await within(portal).findByRole("region", { name: "执行脉络" });
    const node = await within(graph).findByRole("button", { name: "搜索公开资料，已完成。点击查看详细事件" });
    const details = document.getElementById("pi-tool-search") as HTMLDetailsElement;
    details.open = false;
    fireEvent.keyDown(node, { key: "Enter" });
    expect(details.open).toBe(true); expect(details.textContent).toContain("已找到公开来源");
    expect(within(graph).getByRole("button", { name: "待验证判断，未开始。点击聚焦" }).getAttribute("class")).toContain("status-idle");
    await userEvent.click(within(graph).getByRole("button", { name: "收起" }));
    expect(within(graph).queryByRole("group", { name: "研究执行脉络" })).toBeNull();
  } finally { portal.remove(); }
});


const compactRequest = "20000000-0000-4000-8000-000000000002";
const nextRequest = "30000000-0000-4000-8000-000000000003";
const previousRun = { ...running, id: "previous-run", startedAt: "2020-01-01T00:00:00.000Z", status: "completed" as const };
function operationFrame(body: EventBody, sequence = 0, snapshot = false, requestId = compactRequest): WebEvent {
  return { ...frame(body, sequence, snapshot), requestId, streamId: requestId };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function untilAborted(signal: AbortSignal) {
  return signal.aborted ? Promise.resolve() : new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}

test("刷新快照恢复压缩和重试阶段；取消操作不携带旧研究编号，重试结束清除提示", async () => {
  const user = userEvent.setup(), retryEnded = gate();
  client.cancel.mockResolvedValue({});
  client.events.mockImplementation(async function* (_id, _request, options) {
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: previousRun,
      operation: { requestId: compactRequest, kind: "compact", status: "active" },
      activity: { compaction: { reason: "manual" }, retry: { attempt: 2, maxAttempts: 3, delayMs: 3000 } },
      notices: { rate_limit: "模型服务出现限流，请留意重试状态。" } } }, 0, true);
    await retryEnded.promise;
    yield operationFrame({ type: "retry", data: { phase: "end", attempt: 2, success: true } }, 1);
    await untilAborted(options.signal);
  });
  const view = mount("/research/" + id);
  expect(await screen.findByText("正在压缩会话上下文…")).toBeTruthy();
  expect(screen.getByText(/模型请求正在重试（第 2 次，共 3 次）/).textContent).toContain("本次等待 3 秒");
  const header = view.container.querySelector(".pi-research-header")!;
  expect(header.textContent).toContain("正在压缩上下文");
  expect(header.textContent).toContain("上次研究：已完成");
  expect(header.textContent).not.toMatch(/\d+ 分 \d+ 秒/);
  await user.click(screen.getByRole("button", { name: "停止", exact: true }));
  await waitFor(() => expect(client.cancel).toHaveBeenCalledWith(id, compactRequest, undefined));
  await act(async () => { retryEnded.release(); });
  await waitFor(() => expect(screen.queryByText(/模型请求正在重试/)).toBeNull());
  expect(screen.queryByText("模型重试结束")).toBeNull();
  expect(screen.queryByText("模型服务出现限流，请留意重试状态。")).toBeNull();
  expect(screen.getByText("正在压缩会话上下文…")).toBeTruthy();
});

test("只有 done.error 的失败快照显示真实错误，压缩失败与上次研究完成分别显示", async () => {
  client.events.mockImplementation(async function* () {
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: previousRun,
      operation: { requestId: compactRequest, kind: "compact", status: "failed" },
      activity: { compaction: { reason: "manual" } } } }, 0, true);
    yield operationFrame({ type: "done", data: { status: "failed", run: previousRun,
      error: { code: "COMPACTION_FAILED", message: "摘要服务当前不可用", requestId: compactRequest } } }, 0, true);
  });
  const view = mount("/research/" + id);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("摘要服务当前不可用"));
  const header = view.container.querySelector(".pi-research-header")!;
  expect(header.textContent).toContain("上下文压缩失败");
  expect(header.textContent).toContain("上次研究：已完成");
  expect(screen.queryByText("正在压缩会话上下文…")).toBeNull();
  expect(screen.queryByRole("button", { name: "恢复研究" })).toBeNull();
  expect(client.chat).not.toHaveBeenCalled();
});

test.each([
  ["cancelled", "上下文压缩已取消"],
  ["interrupted", "上下文压缩已中断"],
] as const)("压缩 %s 后保留未投递消息，用户确认前不自动发送", async (status, label) => {
  const user = userEvent.setup();
  client.inputs.mockResolvedValue([{ requestId: nextRequest, operationRequestId: compactRequest,
    message: "压缩后补充资料", priority: "steer", status: "interrupted", createdAt: new Date().toISOString() }]);
  client.events.mockImplementation(async function* () {
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: previousRun,
      operation: { requestId: compactRequest, kind: "compact", status } } }, 0, true);
    yield operationFrame({ type: "done", data: { status, run: previousRun } }, 0, true);
  });
  const view = mount("/research/" + id);
  expect(await screen.findByText("消息尚未投递，已保留；请确认后再发送。")).toBeTruthy();
  expect(view.container.querySelector(".pi-research-header")?.textContent).toContain(label);
  expect(client.chat).not.toHaveBeenCalled();
  expect(client.submitInput).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "放回输入框" }));
  expect(screen.getByLabelText("研究消息")).toHaveProperty("value", "压缩后补充资料");
  expect(client.chat).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "发送", exact: true }));
  await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));
  expect(client.chat.mock.calls[0][0]).toMatchObject({ sessionId: id, message: "压缩后补充资料" });
});

test("手动压缩期间发送消息先保存队列，失败后保留待确认消息", async () => {
  const user = userEvent.setup(), failed = gate();
  let queue: object[] = [];
  client.inputs.mockImplementation(async () => queue);
  client.events.mockImplementation(async function* () {
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: previousRun,
      operation: { requestId: compactRequest, kind: "compact", status: "active" },
      activity: { compaction: { reason: "manual" } } } }, 0, true);
    await failed.promise;
    queue = queue.map(input => ({ ...input, status: "interrupted" }));
    yield operationFrame({ type: "done", data: { status: "failed", run: previousRun,
      error: { code: "COMPACTION_FAILED", message: "压缩未能完成", requestId: compactRequest } } }, 1);
  });
  client.submitInput.mockImplementation(async (_id, input) => {
    const value = { ...input, operationRequestId: compactRequest, status: "queued", createdAt: new Date().toISOString() };
    queue = [value]; return value;
  });
  mount("/research/" + id);
  await screen.findByText("压缩期间发送的消息会先保存，压缩成功后自动开始研究。");
  fireEvent.change(screen.getByLabelText("研究消息"), { target: { value: "等待压缩后查询新资料" } });
  await user.selectOptions(screen.getByLabelText("处理顺序"), "followUp");
  await user.click(screen.getByRole("button", { name: "发送", exact: true }));
  expect(await screen.findByText("等待压缩完成，成功后自动发送")).toBeTruthy();
  expect(client.submitInput.mock.calls[0]).toEqual([id, expect.objectContaining({ message: "等待压缩后查询新资料", priority: "followUp" })]);
  expect(screen.getByLabelText("研究消息")).toHaveProperty("value", "");
  expect(client.chat).not.toHaveBeenCalled();
  await act(async () => { failed.release(); });
  expect(await screen.findByText("消息尚未投递，已保留；请确认后再发送。")).toBeTruthy();
  expect(await screen.findByText("压缩未能完成")).toBeTruthy();
  expect(client.chat).not.toHaveBeenCalled();
});

test("压缩成功交接后的事件继续读取，停止按钮使用新请求及新研究编号", async () => {
  const user = userEvent.setup(), compactDone = gate(), researchStarted = gate();
  const nextRun = { ...running, id: "next-run" };
  client.cancel.mockResolvedValue({});
  client.events.mockImplementation(async function* (_id, _request, options) {
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: previousRun,
      operation: { requestId: compactRequest, kind: "compact", status: "active" } } }, 0, true);
    await compactDone.promise;
    yield operationFrame({ type: "done", data: { status: "completed", run: previousRun, nextRequestId: nextRequest } }, 1);
    await researchStarted.promise;
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: nextRun,
      operation: { requestId: nextRequest, kind: "chat", status: "active" } } }, 0, true, nextRequest);
    await untilAborted(options.signal);
  });
  const view = mount("/research/" + id);
  await screen.findByText("压缩期间发送的消息会先保存，压缩成功后自动开始研究。");
  await act(async () => { compactDone.release(); });
  await waitFor(() => expect(view.container.querySelector(".pi-research-header")?.textContent).toContain("正在开始排队研究"));
  await user.click(screen.getByRole("button", { name: "停止", exact: true }));
  await waitFor(() => expect(client.cancel).toHaveBeenLastCalledWith(id, nextRequest, undefined));
  await act(async () => { researchStarted.release(); });
  await waitFor(() => expect(view.container.querySelector(".pi-research-header")?.textContent).toContain("正在处理"));
  expect(screen.queryByText(/上次研究：/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "停止", exact: true }));
  await waitFor(() => expect(client.cancel).toHaveBeenLastCalledWith(id, nextRequest, "next-run"));
  expect(client.chat).not.toHaveBeenCalled();
  expect(client.compact).not.toHaveBeenCalled();
});


test("自动研究交接后的读取失败保留新请求，停止和补充消息不会重新 POST 研究", async () => {
  const user = userEvent.setup();
  client.cancel.mockResolvedValue({});
  client.submitInput.mockResolvedValue({ requestId: "input", status: "queued" });
  client.events.mockImplementation(async function* () {
    yield operationFrame({ type: "snapshot", data: { phase: "begin", run: previousRun,
      operation: { requestId: compactRequest, kind: "compact", status: "active" } } }, 0, true);
    yield operationFrame({ type: "done", data: { status: "completed", run: previousRun, nextRequestId: nextRequest } }, 1);
    throw new Error("无法读取后续事件");
  });
  const view = mount("/research/" + id);
  await screen.findByText("无法读取后续事件");
  expect(view.container.querySelector(".pi-research-header")?.textContent).toContain("后续研究连接中断");
  await user.click(screen.getByRole("button", { name: "停止", exact: true }));
  await waitFor(() => expect(client.cancel).toHaveBeenCalledWith(id, nextRequest, undefined));
  fireEvent.change(screen.getByLabelText("研究消息"), { target: { value: "补充后续研究说明" } });
  await user.click(screen.getByRole("button", { name: "发送", exact: true }));
  await waitFor(() => expect(client.submitInput).toHaveBeenCalledWith(id, expect.objectContaining({ message: "补充后续研究说明" })));
  expect(screen.getByText("无法读取后续事件")).toBeTruthy();
  expect(client.chat).not.toHaveBeenCalled();
  expect(client.compact).not.toHaveBeenCalled();
});

const scopeDiscussion = { version: 1, phase: "survey" as const, pending: { id: "10000000-0000-4000-8000-000000000099", version: 1, kind: "scope" as const, summary: "请确认研究范围", options: [{ id: "scope-a", label: "核查工程能力", description: "从原始文档核查", recommended: true, evidenceIds: [] }] } };
test("创建默认共同讨论，自主模式明确发送且刷新草稿仍保留", async () => {
  const user = userEvent.setup(); let view = mount();
  expect(screen.getByRole("radio", { name: /共同讨论/ })).toHaveProperty("checked", true);
  await user.click(screen.getByRole("radio", { name: /自主研究/ }));
  fireEvent.change(screen.getByLabelText("研究问题"), { target: { value: "核查研究方向" } });
  view.unmount(); view = mount();
  expect(screen.getByRole("radio", { name: /自主研究/ })).toHaveProperty("checked", true);
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  await waitFor(() => expect(client.startResearch).toHaveBeenCalledTimes(1)); expect(client.startResearch.mock.calls[0][0].mode).toBe("autonomous");
});

test("刷新恢复待讨论状态，普通消息只请求继续讨论，明确确认提交结构化动作", async () => {
  const user = userEvent.setup();
  client.events.mockImplementation(async function* () { yield frame({ type: "snapshot", data: { phase: "begin", run: { ...running, status: "completed" }, discussion: scopeDiscussion } }, 0, true); yield frame({ type: "done", data: { status: "completed", run: { ...running, status: "completed" }, discussion: scopeDiscussion } }, 1); });
  client.chat.mockImplementation(client.events.getMockImplementation());
  mount(`/research/${id}`);
  await screen.findByRole("region", { name: "第一轮讨论：确定研究方向" });
  expect(screen.getByText("等待你的回复：确定研究方向")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("研究消息"), { target: { value: "先讨论研究对象" } });
  await user.click(screen.getByRole("button", { name: "发送补充" }));
  await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(1));
  expect(client.chat.mock.calls[0][0].discussion).toMatchObject({ id: scopeDiscussion.pending.id, version: 1, action: "revise", selected: [], comment: "先讨论研究对象" });
  expect(client.submitInput).not.toHaveBeenCalled();
  await user.click(screen.getByRole("radio", { name: /核查工程能力/ }));
  await user.click(screen.getByRole("button", { name: "确认方向，继续研究" }));
  await waitFor(() => expect(client.chat).toHaveBeenCalledTimes(2));
  expect(client.chat.mock.calls[1][0].discussion).toMatchObject({ action: "confirm", selected: ["scope-a"] });
  expect(client.chat.mock.calls[1][0].message).toBe("我确认研究方向：核查工程能力。");
});

test("右侧草稿从恢复快照显示，保存完成后清除且不作为正式版本", async () => {
  let finish!: () => void;
  client.events.mockImplementation(async function* (_id, _request, options) {
    yield frame({ type: "snapshot", data: { phase: "begin", run: running } }, 0, true);
    yield frame({ type: "tool.progress", data: { id: "report", name: "save_report", status: "running", progress: { phase: "writing", message: "正在撰写研究报告" }, preview: { title: "研究报告草稿", content: "## 当前判断\n这些结论仍在形成。" } } }, 1, true);
    await new Promise<void>(resolve => { finish = resolve; });
    yield frame({ type: "tool.end", data: { id: "report", name: "save_report", status: "completed", preview: null, summary: { materialId: "m5" } } }, 2);
    yield frame({ type: "done", data: { status: "completed", run: { ...running, status: "completed" } } }, 3);
  });
  mount(`/research/${id}`);
  const preview = await screen.findByRole("region", { name: "正在形成的研究草稿" });
  expect(within(preview).getByText("这些结论仍在形成。")).toBeTruthy(); expect(within(preview).queryByRole("button", { name: "下载 Markdown" })).toBeNull();
  await act(async () => finish());
  await waitFor(() => expect(screen.queryByRole("region", { name: "正在形成的研究草稿" })).toBeNull());
});

test("异步结果到达后新增计划提醒阅读旧内容的用户，不改变当前位置", async () => {
  const view = mount(`/research/${id}`); await waitFor(() => expect(screen.queryByRole("button", { name: "停止" })).toBeNull());
  const viewport = view.container.querySelector(".pi-messages") as HTMLDivElement;
  Object.defineProperties(viewport, { scrollHeight: { value: 1400 }, clientHeight: { value: 300 } }); viewport.scrollTop = 40; fireEvent.scroll(viewport);
  const existing = queries.getQueryData<Record<string, unknown>>(["results", id])!;
  await act(async () => { queries.setQueryData(["results", id], { ...existing, documents: [{ id: "material:m6", kind: "note", role: "response", title: "新研究计划", markdown: "计划内容", result: { kind: "plan", plan: { title: "新研究计划", objective: "核对资料", scope: "公开来源", steps: [{ id: "read", title: "读取材料", description: "核对原文" }], deliverables: ["证据记录"], constraints: [] } } }] }); });
  await screen.findByText("新研究计划"); expect(await screen.findByRole("button", { name: "查看最新进展" })).toBeTruthy(); expect(viewport.scrollTop).toBe(40);
});

test("仅工具事件也逐字显示讨论摘要，置于对话滚动区外，交付后切换表单且不重复", async () => {
  let extend!: () => void, deliver!: () => void, settle!: () => void;
  const summary = "已了解公开资料，建议核查工具执行的可靠性。";
  client.events.mockImplementation(async function* () {
    yield frame({ type: "snapshot", data: { phase: "begin", run: running, discussion: { version: 0, phase: "survey" } } }, 0, true);
    yield frame({ type: "tool.progress", data: { id: "discussion", name: "present_discussion", status: "running", progress: { phase: "discussing", message: "正在生成讨论摘要" }, previewDelta: { title: "讨论", delta: "已了解公开资料，", reset: true } } }, 1);
    await new Promise<void>(resolve => { extend = resolve; });
    yield frame({ type: "tool.progress", data: { id: "discussion", name: "present_discussion", status: "running", progress: { phase: "discussing", message: "正在生成讨论摘要" }, previewDelta: { delta: "建议核查工具执行的可靠性。" } } }, 2);
    await new Promise<void>(resolve => { deliver = resolve; });
    yield frame({ type: "tool.end", data: { id: "discussion", name: "present_discussion", status: "completed", preview: null, result: summary } }, 3);
    await new Promise<void>(resolve => { settle = resolve; });
    yield frame({ type: "done", data: { status: "completed", run: { ...running, status: "completed" }, discussion: { ...scopeDiscussion, pending: { ...scopeDiscussion.pending, summary } } } }, 4);
  });
  const view = mount(`/research/${id}`);
  let live = await screen.findByRole("region", { name: "正在生成的讨论摘要" });
  expect(within(live).getByText("已了解公开资料，")).toBeTruthy(); expect(live.closest(".pi-messages")).toBeNull();
  expect(view.container.querySelector(".pi-conversation")?.firstElementChild).toBe(live);
  expect(screen.queryByRole("region", { name: "正在形成的研究草稿" })).toBeNull();
  await act(async () => extend()); live = screen.getByRole("region", { name: "正在生成的讨论摘要" });
  expect(within(live).getByText(summary)).toBeTruthy();
  await act(async () => deliver()); expect(within(live).getByText(summary)).toBeTruthy();
  await act(async () => settle());
  await waitFor(() => expect(screen.queryByRole("region", { name: "正在生成的讨论摘要" })).toBeNull());
  const form = await screen.findByRole("region", { name: "第一轮讨论：确定研究方向" }); expect(within(form).getByText(summary)).toBeTruthy();
  expect(view.container.querySelector(".work-query-list")?.textContent ?? "").not.toContain(summary);
});

test.each(["failed", "cancelled"] as const)("讨论预览在%s终态清除，不作为成功提交或报告", async status => {
  let finish!: () => void;
  client.events.mockImplementation(async function* () {
    yield frame({ type: "snapshot", data: { phase: "begin", run: running, discussion: { version: 0, phase: "survey" } } }, 0, true);
    yield frame({ type: "tool.progress", data: { id: "discussion", name: "present_discussion", status: "running", preview: { title: "讨论", content: "未提交的讨论片段" }, progress: { phase: "discussing", message: "正在生成讨论摘要" } } }, 1, true);
    await new Promise<void>(resolve => { finish = resolve; });
    yield frame({ type: "done", data: { status, run: { ...running, status }, discussion: { version: 0, phase: "survey" }, ...(status === "failed" ? { error: { code: "FAILED", message: "讨论未完成" } } : {}) } }, 2);
  });
  mount(`/research/${id}`); await screen.findByRole("region", { name: "正在生成的讨论摘要" });
  await act(async () => finish());
  await waitFor(() => expect(screen.queryByRole("region", { name: "正在生成的讨论摘要" })).toBeNull());
  expect(screen.queryByRole("region", { name: "第一轮讨论：确定研究方向" })).toBeNull();
  expect(screen.queryByRole("region", { name: "正在形成的研究草稿" })).toBeNull();
});
