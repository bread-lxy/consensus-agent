import { materialDate } from "../src/material-display";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EvidenceReader } from "../src/materials";
import { EvidenceView } from "../src/EvidenceView";
import { Markdown } from "../src/components";
import type { MaterialDescription } from "@consensus/web-client";

const { client } = vi.hoisted(() => ({ client: { material: vi.fn(), materialText: vi.fn(), download: vi.fn(), materials: vi.fn() } }));
vi.mock("../src/api", () => ({ client }));
const material = (id: string, kind: MaterialDescription["kind"] = "source"): MaterialDescription => ({ material_id: id, kind, title: `来源 ${id}`, url: `https://${id}.example.org/source`, author: `作者 ${id}`, created_at: "2026-12-13T00:00:00Z", sha256: "a".repeat(64), total_lines: 80, indexed_text: "full" });
let queries: QueryClient;
beforeEach(() => { vi.resetAllMocks(); queries = new QueryClient({ defaultOptions: { queries: { retry: false } } }); });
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
  mount(<EvidenceView materials={[material("m1"), material("m2", "search")]} openMaterial={open} />);
  expect(screen.getByText("2 份材料 · 2 个来源域名")).toBeTruthy();
  await user.selectOptions(screen.getByRole("combobox", { name: "材料类型筛选" }), "source");
  expect(screen.queryByRole("heading", { name: "来源 m2" })).toBeNull();
  await user.selectOptions(screen.getByRole("combobox", { name: "材料类型筛选" }), "all");
  await user.type(screen.getByRole("textbox", { name: "搜索证据" }), "作者 m2");
  await user.click(screen.getByRole("button", { name: /来源 m2/ }));
  expect(open).toHaveBeenCalledWith("m2");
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
