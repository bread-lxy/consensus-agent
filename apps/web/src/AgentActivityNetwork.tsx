import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MessageView, ToolView } from "@consensus/web-client";
import { ChevronDown, Radio } from "lucide-react";
import { useMedia } from "./layout";
import "./AgentActivityNetwork.css";

const groups = ["问题与对话", "检索与阅读", "分析与计算", "研究笔记", "研究结果"];
const points = [{ x: 110, y: 36 }, { x: 174, y: 112 }, { x: 150, y: 238 }, { x: 64, y: 238 }, { x: 43, y: 112 }];
const groupOf = (tool: ToolView) => tool.name === "save_note" ? 3 : tool.name === "run_python" ? 2 : 1;
const labels: Record<string, string> = { search_web: "搜索公开资料", read_source: "读取原始来源", read_material: "读取研究材料", search_materials: "检索研究材料", view_pdf_page: "查看 PDF 原页", save_note: "保存研究笔记", run_python: "执行研究计算" };
/** 沿用旧版 SVG 节点图与样式，节点状态改为读取 Pi 的实际消息和工具记录。 */
export function AgentActivityNetwork({ messages, tools, busy, waiting, openTool, openResults }: {
  messages: MessageView[]; tools: ToolView[]; busy: boolean; waiting: boolean;
  openTool: (id: string) => void; openResults: () => void;
}) {
  const [target, setTarget] = useState<HTMLElement | null>(null), [collapsed, collapse] = useState(false), [selected, select] = useState<number | null>(null);
  const mobile = useMedia("screen and (max-width: 1100px)");
  useEffect(() => { setTarget(document.getElementById("sidebar-network")); }, []);
  const answers = messages.filter(message => message.role === "assistant" && message.finished && !message.hasTools && !message.error && message.blocks.some(block => block.channel === "text" && block.text.trim()));
  const counts = [messages.filter(message => message.role === "user").length, ...[1, 2, 3].map(group => tools.filter(tool => groupOf(tool) === group).length), answers.length];
  const status = (group: number) => tools.some(tool => groupOf(tool) === group && tool.status === "running") ? "active" : tools.some(tool => groupOf(tool) === group && tool.status === "failed") ? "failed" : group === 4 && busy ? (waiting ? "waiting" : "active") : counts[group] ? "completed" : "idle";
  const latest = tools.slice(-8);
  const choose = (group: number) => { select(group); if (group === 4) openResults(); };
  const node = <section className={`agent-network-card pi-network ${target && !mobile ? "pi-network-sidebar" : ""}`} aria-label="研究节点图">
    <header className="agent-network-header"><div><span className="eyebrow">研究过程</span><h2>研究节点图</h2></div><button className="agent-network-toggle" aria-label={collapsed ? "展开研究节点图" : "折叠研究节点图"} aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}><ChevronDown size={16} /></button></header>
    <div className="agent-network-summary"><Radio size={13} /><span>{waiting ? "等待授权" : busy ? "研究正在进行" : tools.length || answers.length ? "已保存执行记录" : "等待研究开始"}</span></div>
    {!collapsed && <>
      <div className="agent-network-canvas"><svg viewBox="0 0 220 300" role="group" aria-label="研究活动节点">
        {points.map((point, index) => <line key={index} className={`agent-network-edge status-${status(index)}`} x1="110" y1="145" x2={point.x} y2={point.y} />)}
        <g className="agent-network-hub"><circle cx="110" cy="145" r="22" /><text x="110" y="149" textAnchor="middle">Agent</text></g>
        {points.map((point, index) => <g key={index} className={`agent-network-stage status-${status(index)}`} role="button" tabIndex={0} aria-label={`${groups[index]}，${counts[index]} 条记录`} onClick={() => choose(index)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(index); } }}>
          <circle cx={point.x} cy={point.y} r="19" /><text x={point.x} y={point.y + 4} textAnchor="middle">{counts[index]}</text><text className="agent-network-stage-label" x={point.x} y={point.y + 36} textAnchor="middle">{groups[index]}</text>
        </g>)}
        {latest.map((tool, index) => {
          const point = points[groupOf(tool)]!, angle = index * 2.4, x = point.x + Math.cos(angle) * 31, y = point.y + Math.sin(angle) * 31;
          return <g key={tool.id} className={`agent-network-event status-${tool.status === "running" ? "active" : tool.status}`} role="button" tabIndex={0} aria-label={`查看操作：${labels[tool.name] ?? tool.name}（${tool.status === "running" ? "执行中" : tool.status === "completed" ? "已完成" : "执行异常"}）`} onClick={() => openTool(tool.id)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openTool(tool.id); } }}><title>{labels[tool.name] ?? tool.name}</title><line className="agent-network-event-edge" x1={point.x} y1={point.y} x2={x} y2={y} /><circle cx={x} cy={y} r="6" /></g>;
        })}
      </svg></div>
      <div className="pi-network-groups">{groups.map((group, index) => <button key={group} onClick={() => choose(index)} aria-pressed={selected === index}>{group}<span>{counts[index]}</span></button>)}</div>
      <div className="pi-network-records">{(selected === null ? latest : tools.filter(tool => groupOf(tool) === selected).slice(-8)).map(tool => <button key={tool.id} onClick={() => openTool(tool.id)}><span className={`pi-node-dot status-${tool.status}`} />{labels[tool.name] ?? tool.name}</button>)}{selected === 0 && <p>已提出 {counts[0]} 条研究消息。</p>}{selected === 4 && <button onClick={openResults}>查看研究结果</button>}{selected !== null && selected > 0 && selected < 4 && !counts[selected] && <p>尚无对应执行记录。</p>}</div>
      <footer className="agent-network-footer">{tools.length} 次工具操作 · {answers.length} 个回答</footer>
    </>}
  </section>;
  return target && !mobile ? createPortal(node, target) : node;
}
