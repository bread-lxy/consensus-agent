import { useState } from "react";
import { ChevronDown, Clock3, LoaderCircle } from "lucide-react";
import type { MessageView, ToolView } from "@consensus/web-client";
import { ErrorNotice, Markdown } from "./components";
import { statusLabels } from "./model";
import { toolLabels } from "./activity-network-model";

type OpenMaterial = (id: string, line?: number) => void;
export function toolDescription(tool: ToolView) {
  return tool.progress?.message ?? tool.input?.query ?? tool.input?.url ?? tool.input?.title ?? tool.summary?.title ?? tool.input?.materialIds?.join("、") ?? "";
}
function SourceLink({ url, title }: { url: string; title: string }) {
  let safe = false;
  try { safe = ["https:", "http:"].includes(new URL(url).protocol); } catch { /* 无效地址只展示文本。 */ }
  return safe ? <a href={url} target="_blank" rel="noopener noreferrer">{title}</a> : <span>{title}</span>;
}
export function ToolCard({ tool, openMaterial }: { tool: ToolView; openMaterial: OpenMaterial }) {
  const [open, setOpen] = useState(tool.status === "running");
  const description = toolDescription(tool);
  return <details id={`pi-tool-${tool.id}`} tabIndex={-1} open={open} onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }} className="pi-tool operation-row timeline-operation">
    <summary><span className="operation-title">{toolLabels[tool.name] ?? tool.name}</span><span className="operation-detail">{description}</span><span>{statusLabels[tool.status] ?? tool.status}</span></summary>
    <div className="operation-inspector">
      {tool.input?.query && <p><strong>查询：</strong>{tool.input.query}</p>}{tool.input?.url && <p><SourceLink url={tool.input.url} title={tool.input.url} /></p>}
      {tool.summary?.count !== undefined && <p>取得 {tool.summary.count} 条结果{tool.summary.cached ? " · 使用已保存结果" : ""}</p>}
      {tool.summary?.materialId && <button className="text-button" type="button" onClick={() => openMaterial(tool.summary!.materialId!)}>查看材料 {tool.summary.materialId}</button>}
      {tool.summary?.items?.map((item, index) => <p key={`${item.materialId ?? item.url ?? index}:${index}`}>{item.materialId ? <button className="text-button" type="button" onClick={() => openMaterial(item.materialId!, item.line)}>{item.title ?? item.materialId}</button> : item.url ? <SourceLink url={item.url} title={item.title ?? item.url} /> : item.title}{item.page !== undefined && <> · 第 {item.page} 页</>}</p>)}
      {tool.summary?.warnings?.map((warning, index) => <p className="pi-notice" key={index}>{warning}</p>)}
      {tool.result && <details className="tool-raw"><summary>完整工具摘要</summary><pre>{tool.result}</pre></details>}
      {tool.truncated && <p className="muted">工具摘要已截短，完整资料请打开材料。</p>}
      {tool.calculation?.output_files.map(file => <p key={file.name}>{file.name} · {file.status === "saved" ? "已保存" : file.reason ?? file.status}{file.material_id && <button className="text-button" onClick={() => openMaterial(file.material_id!)}>查看文件</button>}</p>)}
      {tool.durationMs !== undefined && <small>{(tool.durationMs / 1000).toFixed(1)} 秒</small>}
    </div>
  </details>;
}
type Work = { id: string; tools: ToolView[]; thoughts: MessageView[]; records: ({ kind: "thought"; message: MessageView } | { kind: "tool"; tool: ToolView })[] };
// 迁移旧 ResearchProcess.WorkActivity 的工作汇总与展开记录，内容来自真实 Pi 事件。
function WorkActivity({ work, active, waiting, sessionId, openMaterial }: { work: Work; active: boolean; waiting: boolean; sessionId: string; openMaterial: OpenMaterial }) {
  const current = work.tools.findLast(tool => tool.status === "running") ?? work.tools.at(-1);
  const failed = work.tools.some(tool => tool.status === "failed" || tool.status === "unknown");
  const description = current ? toolDescription(current) || toolLabels[current.name] || current.name : active ? "正在整理研究内容" : "分析记录已保存";
  return <section className={`work-activity pi-work-activity ${active ? "working" : ""}`} aria-label="研究工作记录">
    <div className="work-toggle"><span>{active ? <LoaderCircle className="spin" size={15} /> : <Clock3 size={15} />}{waiting ? "等待你的回复" : active ? "工作中" : failed ? "工作记录包含未完成操作" : "已完成工作"}</span><span className="work-current">{description}</span><span className="work-count">{work.tools.length} 项执行记录{work.thoughts.length ? ` · ${work.thoughts.length} 项分析记录` : ""}</span></div>
    {work.tools.length > 0 && <ul className="work-query-list" aria-label="查询与来源摘要">{work.tools.map(tool => <li key={tool.id}><div><strong>{tool.input?.query ?? tool.input?.url ?? tool.input?.title ?? tool.summary?.title ?? toolLabels[tool.name] ?? tool.name}</strong><span className="muted">{statusLabels[tool.status] ?? tool.status}{tool.summary?.count !== undefined ? ` · ${tool.summary.count} 条结果` : ""}</span></div>{tool.progress?.message && <p className="muted">{tool.progress.message}</p>}{tool.name === "present_discussion" && (tool.summary?.excerpt || tool.result) && <Markdown text={tool.summary?.excerpt || tool.result!} sessionId={sessionId} openMaterial={openMaterial} />}{tool.summary?.items?.slice(0, 2).map((item, index) => <p key={index}>{item.materialId ? <button className="text-button" type="button" onClick={() => openMaterial(item.materialId!, item.line)}>{item.title ?? item.materialId}</button> : item.url ? <SourceLink url={item.url} title={item.title ?? item.url} /> : item.title}</p>)}{tool.summary?.materialId && <button className="text-button" type="button" onClick={() => openMaterial(tool.summary!.materialId!)}>查看材料 {tool.summary.materialId}</button>}</li>)}</ul>}
    <details className="work-details"><summary><ChevronDown size={14} />查看全部执行记录（{work.tools.length} 项）{work.thoughts.length > 0 && "与折叠分析"}</summary><div className="operation-list">{work.records.map(record => record.kind === "thought" ? <details className="pi-thinking" key={`thought:${record.message.id}`}><summary>思考内容</summary>{record.message.blocks.filter(block => block.channel === "thinking" && block.text).map(block => <Markdown key={block.index} text={block.text} sessionId={sessionId} openMaterial={openMaterial} />)}</details> : <ToolCard key={record.tool.id} tool={record.tool} openMaterial={openMaterial} />)}</div></details>
  </section>;
}
export function ResearchConversation({ messages, tools, busy, waiting, sessionId, openMaterial }: { messages: MessageView[]; tools: ToolView[]; busy: boolean; waiting: boolean; sessionId: string; openMaterial: OpenMaterial }) {
  const entries: ({ kind: "message"; message: MessageView } | { kind: "work"; work: Work })[] = [];
  let pending: Work | undefined;
  const add = (message?: MessageView, attached: ToolView[] = []) => { if (!pending) pending = { id: message?.id ?? attached[0]?.id ?? "work", tools: [], thoughts: [], records: [] }; if (message?.blocks.some(block => block.channel === "thinking" && block.text)) { pending.thoughts.push(message); pending.records.push({ kind: "thought", message }); } pending.tools.push(...attached); pending.records.push(...attached.map(tool => ({ kind: "tool" as const, tool }))); };
  const flush = () => { if (pending && (pending.tools.length || pending.thoughts.length)) entries.push({ kind: "work", work: pending }); pending = undefined; };
  for (const message of messages) {
    if (message.role === "user" || message.error || message.blocks.some(block => block.channel === "text" && block.text)) { flush(); entries.push({ kind: "message", message }); }
    add(message, tools.filter(tool => tool.afterMessageId === message.id));
  }
  add(undefined, tools.filter(tool => !tool.afterMessageId || !messages.some(message => message.id === tool.afterMessageId))); flush();
  return <>{entries.map((entry, index) => entry.kind === "work" ? <WorkActivity key={`work:${entry.work.id}`} work={entry.work} active={entry.work.tools.some(tool => tool.status === "running") || busy && index === entries.length - 1} waiting={waiting && index === entries.length - 1} sessionId={sessionId} openMaterial={openMaterial} /> : (entry.message.error || entry.message.blocks.some(block => block.channel === "text" && block.text)) && <article key={entry.message.id} className={`pi-message pi-message-${entry.message.role}`}><div className="eyebrow">{entry.message.role === "user" ? "你" : "Consensus"}</div>{entry.message.blocks.filter(block => block.channel === "text" && block.text).sort((a, b) => a.index - b.index).map(block => <Markdown key={block.index} text={block.text} sessionId={sessionId} openMaterial={openMaterial} />)}{entry.message.error && <ErrorNotice message={entry.message.error} />}</article>)}</>;
}
