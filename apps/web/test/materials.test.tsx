import { materialDate } from "../src/material-display";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EvidenceReader } from "../src/materials";
import { EvidenceView } from "../src/EvidenceView";
import { Markdown } from "../src/components";
import { ConsensusView } from "../src/ConsensusView";
import { projectResults } from "../src/result-model";
import { ResultSession } from "../src/result-components";
import type { ResearchResults } from "@consensus/web-client";
import type { MaterialDescription } from "@consensus/web-client";

const { client } = vi.hoisted(() => ({ client: { material: vi.fn(), materialText: vi.fn(), download: vi.fn(), materials: vi.fn() } }));
vi.mock("../src/api", () => ({ client }));
const material = (id: string, kind: MaterialDescription["kind"] = "source"): MaterialDescription => ({ material_id: id, kind, title: `来源 ${id}`, url: `https://${id}.example.org/source`, author: `作者 ${id}`, created_at: "2026-12-13T00:00:00Z", sha256: "a".repeat(64), total_lines: 80, indexed_text: "full" });
let queries: QueryClient;
beforeEach(() => { vi.resetAllMocks(); client.materials.mockResolvedValue({ matches: [], total: 0, next_offset: null }); queries = new QueryClient({ defaultOptions: { queries: { retry: false } } }); });
afterEach(() => { cleanup(); queries.clear(); vi.unstubAllGlobals(); });
function mount(node: React.ReactNode) { return render(<QueryClientProvider client={queries}>{node}</QueryClientProvider>); }

test("旧来源抽屉复制完整提取正文，正文不显示 Markdown 编码，Esc 关闭", async () => {
  const user = userEvent.setup(), close = vi.fn();
  const text = "## 原始内容\n\n" + "超过分页长度的原文。".repeat(120);
  client.material.mockResolvedValue({ ...material("m1"), lines: [{ line: 1, text: "## 原始内容" }], next_line: 41, citation: "m1:L1" });
  client.materialText.mockResolvedValue(text);
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  mount(<EvidenceReader sessionId="session" materialId="m1" close={close} select={vi.fn()} />);
  await waitFor(() => expect(document.querySelector(".material-document h2")?.textContent).toBe("原始内容"));
  expect(document.querySelector(".source-excerpt blockquote")?.textContent).not.toContain("##");
  await user.click(screen.getByRole("button", { name: "复制全文" }));
  await waitFor(() => expect(clipboard).toHaveBeenCalledWith(text));
  expect(await screen.findByText("已复制完整原文")).toBeTruthy();
  await user.keyboard("{Escape}"); expect(close).toHaveBeenCalled();
});

test("引用行号定位保留分页、页码与原文阅读入口", async () => {
  const user = userEvent.setup();
  client.material.mockResolvedValue({ ...material("m1"), lines: [{ line: 42, text: "引用所在原文", page: 3 }], next_line: null, citation: "m1:L42" });
  client.materialText.mockResolvedValue("# 原文\n完整内容");
  mount(<EvidenceReader sessionId="session" materialId="m1" initialLine={42} close={vi.fn()} select={vi.fn()} />);
  expect(await screen.findByText("42（第 3 页）")).toBeTruthy();
  expect(document.getElementById("material-line-m1-42")?.className).toContain("material-highlight");
  await user.click(screen.getByRole("button", { name: "阅读全文" }));
  await waitFor(() => expect(document.querySelector(".material-document h1")?.textContent).toBe("原文"));
});

test("旧证据列表按实际来源域名和材料类型筛选，检索作者", async () => {
  const user = userEvent.setup(), open = vi.fn();
  mount(<EvidenceView sessionId="session" materials={[material("m1"), material("m2", "search")]} openMaterial={open} />);
  expect(screen.getByText("2 份材料 · 2 个来源分组")).toBeTruthy();
  await user.selectOptions(screen.getByRole("combobox", { name: "材料类型筛选" }), "source");
  expect(screen.queryByRole("heading", { name: "来源 m2" })).toBeNull();
  await user.selectOptions(screen.getByRole("combobox", { name: "材料类型筛选" }), "all");
  await user.type(screen.getByRole("textbox", { name: "搜索证据" }), "作者 m2");
  await user.click(screen.getByRole("button", { name: /来源 m2/ }));
  expect(open).toHaveBeenCalledWith("m2", 1);
});

test("证据全文检索读取后续匹配页，并同时按材料、用途和来源分组筛选", async () => {
  const user = userEvent.setup(), open = vi.fn();
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...material(`m${i + 1}`), line: 1, excerpt: `首段 ${i + 1}`,
    source_group: i === 100 ? "原始披露" : "其他来源", purpose: i === 100 ? "counter_evidence" as const : "sampling" as const }));
  client.materials.mockImplementation(async (_id, options) => ({ matches: rows.slice(options.offset, options.offset + 100).map(row => options.query ? { ...row, line: row.material_id === "m101" ? 42 : 7, excerpt: "仅在保存正文后部出现的检验结果" } : row), total: rows.length, next_offset: options.offset === 0 ? 100 : null }));
  mount(<EvidenceView sessionId="session" materials={rows} openMaterial={open} />);
  await screen.findByText("首段 101");
  await user.selectOptions(screen.getByRole("combobox", { name: "材料类型筛选" }), "source");
  await user.selectOptions(screen.getByRole("combobox", { name: "证据用途筛选" }), "counter_evidence");
  await user.selectOptions(screen.getByRole("combobox", { name: "来源分组筛选" }), "已标注：原始披露");
  await user.type(screen.getByRole("textbox", { name: "搜索证据" }), "检验结果");
  expect(await screen.findByText("仅在保存正文后部出现的检验结果")).toBeTruthy();
  expect(client.materials).toHaveBeenCalledWith("session", { query: "检验结果", offset: 100, limit: 100 }, expect.any(AbortSignal));
  expect(screen.getByText("显示 1 份匹配材料")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /来源 m101/ }));
  expect(open).toHaveBeenCalledWith("m101", 42);
});

test("用途缺失保持未标注，发布者搜索保留同一来源的真实摘录", async () => {
  const user = userEvent.setup(), rows = [{ ...material("m1"), publisher: "发布机构甲", line: 1, excerpt: "保存的原文摘要" }, { ...material("m2"), purpose: "directed" as const, line: 1, excerpt: "定向资料" }];
  client.materials.mockImplementation(async (_id, options) => ({ matches: options.query ? [] : rows, total: options.query ? 0 : 2, next_offset: null }));
  mount(<EvidenceView sessionId="session" materials={rows} openMaterial={vi.fn()} />);
  await screen.findByText("保存的原文摘要");
  await user.selectOptions(screen.getByRole("combobox", { name: "证据用途筛选" }), "unmarked");
  expect(screen.queryByRole("heading", { name: "来源 m2" })).toBeNull();
  await user.type(screen.getByRole("textbox", { name: "搜索证据" }), "发布机构甲");
  await waitFor(() => expect(client.materials).toHaveBeenCalledWith("session", { query: "发布机构甲", offset: 0, limit: 100 }, expect.any(AbortSignal)));
  expect(screen.getByText("保存的原文摘要")).toBeTruthy();
  expect(screen.getByRole("button", { name: /来源 m1/ }).textContent).toContain("未标注");
});

test("报告图表经认证下载内嵌并展示真实计算依据，外部图像不发起请求", async () => {
  const user = userEvent.setup(), open = vi.fn();
  vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:figure"; } static revokeObjectURL() {} });
  client.material.mockImplementation(async (_session, id) => id === "m3" ? { ...material("m3", "artifact"), file: { id: "image", name: "chart.png", mediaType: "image/png", size: 20, sha256: "x" }, references: ["m2"] } : { ...material("m2", "calculation"), references: ["m1"] });
  client.download.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  client.materialText.mockResolvedValue(JSON.stringify({ code: "print(3)", logs: "3" }));
  mount(<Markdown sessionId="session" text={"![研究图表](#material:m3)\n\n![远程图](https://example.org/private.png)"} openMaterial={open} />);
  expect(await screen.findByRole("img", { name: "研究图表" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "查看原始尺寸" }).getAttribute("href")).toBe("blob:figure");
  expect(screen.queryByRole("img", { name: "远程图" })).toBeNull();
  await user.click(screen.getByText("查看图表数据与计算依据"));
  await screen.findByText("来源 m2：计算代码");
  expect(client.materialText).toHaveBeenCalledWith("session", "m2", expect.any(AbortSignal));
});


test("来源声明的日期不因浏览器语言或时区改变，带时刻的记录使用中文格式", () => {
  expect(materialDate("2026-12-10")).toBe("2026-12-10");
  expect(materialDate("2026-12-10T08:30:00Z")).toBe(new Date("2026-12-10T08:30:00Z").toLocaleString("zh-CN"));
  expect(materialDate(undefined)).toBe("未记录");
});

test("图表恢复旧版期间、单位与逐点证据表，零值和未知值分别显示", async () => {
  const user=userEvent.setup(),open=vi.fn();
  vi.stubGlobal("URL",class extends URL {static createObjectURL(){return "blob:points";}static revokeObjectURL(){}});
  client.material.mockResolvedValue({...material("m3","artifact"),file:{id:"file",name:"chart.png",mediaType:"image/png",size:1,sha256:"x"},references:[],figure:{materialId:"m3",noteId:"m4",period:"2025—2026年",unit:"件",points:[{label:"2025年",value:12,evidenceIds:["m1"]},{label:"2026年",value:0,evidenceIds:["m2"]},{label:"尚待公布",value:null,evidenceIds:[]}]}});
  client.download.mockResolvedValue(new Blob(["image"],{type:"image/png"}));
  mount(<Markdown sessionId="session" text="![数量图](#material:m3)" openMaterial={open}/>);
  await screen.findByRole("img",{name:"数量图"});
  expect(screen.getByText("期间：2025—2026年 · 单位：件")).toBeTruthy();
  await user.click(screen.getByText("查看图表数据与计算依据"));
  const table=screen.getByRole("table",{name:"图表逐点数据"});
  expect(within(table).getByRole("columnheader",{name:"数值（件）"})).toBeTruthy();
  expect(within(table).getByRole("cell",{name:"0",exact:true})).toBeTruthy();
  const first=within(table).getByRole("row",{name:/2025年/});
  expect(within(first).getByRole("cell",{name:"12",exact:true})).toBeTruthy();
  await user.click(within(first).getByRole("button",{name:"材料 m1"}));expect(open).toHaveBeenCalledWith("m1");
  expect(within(table).getByRole("row",{name:/尚待公布 未提供 未提供/})).toBeTruthy();
  await user.click(screen.getByRole("button",{name:"查看数据说明"}));expect(open).toHaveBeenLastCalledWith("m4");
});

test("旧报告缺少图表数据仍显示图片，指定报告版本使用自己的逐点记录", async () => {
  const user=userEvent.setup();
  vi.stubGlobal("URL",class extends URL {static createObjectURL(){return "blob:versions";}static revokeObjectURL(){}});
  client.material.mockResolvedValue({...material("m3","artifact"),file:{id:"file",name:"chart.png",mediaType:"image/png",size:1,sha256:"x"},references:[],figure:{materialId:"m3",noteId:"m4",period:"最新口径",unit:"件",points:[{label:"最新数值",value:9,evidenceIds:[]}]}});
  client.download.mockResolvedValue(new Blob(["image"],{type:"image/png"}));
  const view=mount(<Markdown sessionId="session" text="![图表](#material:m3)" figures={[]}/>);
  await screen.findByRole("img",{name:"图表"});expect(screen.getByText("期间：未提供 · 单位：未提供")).toBeTruthy();
  await user.click(screen.getByText("查看图表数据与计算依据"));expect(screen.queryByRole("table",{name:"图表逐点数据"})).toBeNull();
  expect(screen.getByText("尚未保存逐点数值与证据记录。")).toBeTruthy();
  view.rerender(<QueryClientProvider client={queries}><Markdown sessionId="session" text="![图表](#material:m3)" figures={[{materialId:"m3",period:"原报告口径",unit:"件",points:[{label:"原记录",value:3,evidenceIds:["m1"]}]}]}/></QueryClientProvider>);
  await screen.findByText("期间：原报告口径 · 单位：件");
  await user.click(screen.getByText("查看图表数据与计算依据"));
  const table=screen.getByRole("table",{name:"图表逐点数据"});expect(within(table).getByRole("cell",{name:"3",exact:true})).toBeTruthy();expect(within(table).queryByText("最新数值")).toBeNull();
});

test("从旧笔记材料阅读图表时使用该笔记保存的说明，不读取后续版本", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:note-version"; } static revokeObjectURL() {} });
  const image = { ...material("m3", "artifact"), file: { id: "image", name: "chart.png", mediaType: "image/png", size: 20, sha256: "x" }, references: [], figure: { materialId: "m3", noteId: "m6", period: "后续报告期间", unit: "件", points: [{ label: "后续值", value: 99, evidenceIds: [] }] } };
  client.material.mockImplementation(async (_session, id) => id === "m3" ? image : { ...material("m4", "note"), lines: [{ line: 1, text: "旧报告" }], next_line: null, citation: "m4:L1", result: { kind: "report", figures: [{ materialId: "m3", period: "旧报告期间", unit: "件", points: [{ label: "旧值", value: 5, evidenceIds: ["m1"] }] }] } });
  client.materialText.mockResolvedValue("![旧报告图表](#material:m3)");
  client.download.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  mount(<EvidenceReader sessionId="session" materialId="m4" close={vi.fn()} select={vi.fn()} />);
  await screen.findByRole("img", { name: "旧报告图表" });
  expect(screen.getByText("期间：旧报告期间 · 单位：件")).toBeTruthy();
  expect(screen.queryByText(/后续报告期间/)).toBeNull();
  await user.click(screen.getByText("查看图表数据与计算依据"));
  expect(within(screen.getByRole("table", { name: "图表逐点数据" })).getByRole("cell", { name: "5", exact: true })).toBeTruthy();
});

test("共识历史快照的内嵌图表各自保留保存期间和数据", async () => {
  vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:consensus-version"; } static revokeObjectURL() {} });
  client.material.mockResolvedValue({ ...material("m3", "artifact"), file: { id: "image", name: "chart.png", mediaType: "image/png", size: 1, sha256: "x" }, references: [], figure: { materialId: "m3", noteId: "m9", period: "其他记录期间", unit: "件", points: [] } });
  client.download.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
  const value: ResearchResults = { sessionId: "session", context: {}, model: { source: "trial", providerId: "test", modelId: "test" }, run: null, messages: [], tools: [], sections: [], materials: [material("m1")], documents: [1, 2].map(version => ({ id: `material:m${version + 3}`, materialId: `m${version + 3}`, kind: "note", role: "note", version, title: `共识记录 ${version}`, markdown: "保存的共识", result: { kind: "consensus", consensus: { question: "研究问题", summary: `![版本 ${version} 图](#material:m3)`, evidenceIds: ["m1"], positions: [] }, figures: [{ materialId: "m3", period: `版本 ${version} 期间`, unit: "件", points: [{ label: "数值", value: version, evidenceIds: ["m1"] }] }] } })) };
  const { bundle } = projectResults(value, "研究");
  mount(<ResultSession value={{ sessionId: "session", openMaterial: vi.fn() }}><ConsensusView bundle={bundle} openEvidence={vi.fn()} /></ResultSession>);
  await screen.findByText("期间：版本 1 期间 · 单位：件");
  expect(screen.getByText("期间：版本 2 期间 · 单位：件")).toBeTruthy();
  expect(screen.queryByText(/其他记录期间/)).toBeNull();
});
