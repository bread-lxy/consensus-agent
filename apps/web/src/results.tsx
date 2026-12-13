import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import type { ResearchResults } from "@consensus/web-client";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading, Markdown } from "./components";
import { messageOf } from "./model";

export function ResultPanel({ sessionId, title, selected, select, openMaterial, quote }: {
  sessionId: string; title: string; selected: string; select: (id: string) => void;
  openMaterial: (id: string, line?: number) => void; quote: (text: string) => void;
}) {
  const result = useQuery({ queryKey: ["results", sessionId], queryFn: () => client.results(sessionId) });
  const navigate = useNavigate();
  const content = useRef<HTMLDivElement>(null), [selection, setSelection] = useState("");
  const answers = result.data?.messages.filter(message => message.role === "assistant" && message.finished && !message.error && !message.hasTools && message.blocks.some(block => block.channel === "text" && block.text.trim())) ?? [];
  const notes = result.data?.materials.filter(material => material.kind === "note" || material.file?.mediaType === "text/markdown") ?? [];
  const options = [...answers.map((answer, index) => ({ id: `answer:${answer.id}`, name: `回答 ${index + 1}${answer.timestamp ? ` · ${new Date(answer.timestamp).toLocaleString()}` : ""}` })),
    ...notes.map(note => ({ id: `material:${note.material_id}`, name: `${note.title} · ${note.material_id}` }))];
  const current = options.find(option => option.id === selected) ?? options.findLast(option => option.id.startsWith("answer:")) ?? options.at(-1);
  const answer = answers.find(value => `answer:${value.id}` === current?.id), note = notes.find(value => `material:${value.material_id}` === current?.id);
  const noteText = useQuery({ queryKey: ["result-note", sessionId, note?.material_id], enabled: Boolean(note), queryFn: async () => (await client.download(sessionId, note!.material_id)).text() });
  const text = answer?.blocks.filter(block => block.channel === "text").map(block => block.text).join("\n\n") ?? noteText.data ?? "";
  const file = useMutation({ mutationFn: async (format: "markdown" | "json" | "csv") => {
    const blob = format === "markdown" && note ? await client.download(sessionId, note.material_id) : await client.exportResearch(sessionId, format, answer?.id);
    downloadBlob(blob, format === "markdown" ? `${title.slice(0, 80)}.md` : format === "json" ? "research.json" : "evidence.csv");
  } });
  useEffect(() => setSelection(""), [current?.id]);
  if (result.isPending) return <Loading />;
  if (result.isError) return <ErrorNotice message={messageOf(result.error)} retry={() => void result.refetch()} />;
  return <>
    <ResearchContext value={result.data} />
    <div className="pi-actions pi-result-actions"><button className="text-button" onClick={() => navigate("/new", { state: { parentSessionId: sessionId, context: `关联研究：${title}\n${text.slice(0, 10000)}` } })}>新建关联研究</button></div>
    {!current ? <p className="pi-empty">研究回答和保存的笔记会显示在这里。运行结束后可以导出并继续追问。</p> : <>
      <label className="field">结果与版本<select value={current.id} onChange={event => select(event.target.value)}>{options.map(option => <option value={option.id} key={option.id}>{option.name}</option>)}</select></label>
      {noteText.isError && <ErrorNotice message={messageOf(noteText.error)} />}{note && noteText.isPending && <Loading />}
      <div className="pi-actions pi-export-actions"><button className="button" disabled={!text || file.isPending} onClick={() => file.mutate("markdown")}>下载 Markdown</button><button className="button" disabled={!text} onClick={() => window.print()}>打印 / PDF</button></div>
      <p className="muted">选中正文后，可以引用原文继续提问。PDF 使用浏览器打印中的“保存为 PDF”。</p>
      {!!selection && <div className="pi-actions pi-quote-actions">{["解释", "核查", "修改"].map(action => <button className="button" key={action} onClick={() => quote(`请${action}以下内容（${current.name}，${current.id}）：\n\n${selection.split("\n").map(line => `> ${line}`).join("\n")}\n\n`)}>{action}选中内容</button>)}</div>}
      <div className="pi-print-report" ref={content} onMouseUp={event => {
        if (event.target instanceof Element && event.target.closest("button,a")) return;
        const range = window.getSelection();
        setSelection(range && range.rangeCount && content.current?.contains(range.getRangeAt(0).commonAncestorContainer) ? range.toString().trim().slice(0, 6000) : "");
      }}><h2>{title}</h2><p className="muted">{current.name}</p><Markdown text={text} openMaterial={openMaterial} />
        <section className="pi-source-index"><h3>材料索引（{result.data.materials.length}）</h3>{result.data.materials.map(material => <p key={material.material_id}><button className="text-button" onClick={() => openMaterial(material.material_id)}>{material.material_id} · {material.title}</button>{material.url && <> · <a href={material.url} target="_blank" rel="noopener noreferrer">原始来源</a></>}</p>)}</section>
      </div>
    </>}
    <div className="pi-actions pi-export-actions"><button className="button" disabled={file.isPending} onClick={() => file.mutate("json")}>导出完整记录 JSON</button><button className="button" disabled={file.isPending} onClick={() => file.mutate("csv")}>导出证据 CSV</button></div>
    {file.isError && <ErrorNotice message={messageOf(file.error)} />}
  </>;
}
export function ResearchContext({ value }: { value: ResearchResults }) {
  const labels = { purpose: "研究用途", scope: "研究范围", informationCutoff: "信息截止时间", outputPreference: "输出要求" } as const;
  return <details className="pi-tool pi-context"><summary>研究条件与模型</summary>{Object.entries(value.context).map(([key, text]) => text && <p key={key}><strong>{labels[key as keyof typeof labels] ?? key}：</strong>{key === "informationCutoff" && Number.isFinite(Date.parse(text)) ? new Date(text).toLocaleString() : text}</p>)}<p>模型：{value.model.modelId}（{value.model.source === "trial" ? "平台体验模型" : value.model.providerId}）</p>{value.parentSessionId && <Link className="text-button" to={`/research/${value.parentSessionId}`}>查看关联的原研究</Link>}</details>;
}
