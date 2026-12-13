import { AlertCircle, LoaderCircle } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import type { Components } from "react-markdown";
import type { ResultFigure } from "@consensus/web-client";
import { materialReferences, materialTarget } from "./material-markdown";
import { ReportFigure } from "./ReportFigure";
export function Modal({ children, close }: { children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className="pi-modal" aria-label="模型连接" onCancel={event => { event.preventDefault(); close(); }}>{children}</dialog>;
}
export function Loading({ label = "正在读取…" }: { label?: string }) { return <div className="loading-state" role="status"><LoaderCircle size={18} className="spin" />{label}</div>; }
export function ErrorNotice({ message, retry }: { message: string; retry?: () => void }) { return <div className="error-notice" role="alert"><AlertCircle size={17} /><span>{message}</span>{retry && <button className="text-button" onClick={retry}>重试</button>}</div>; }
export function Markdown({ text, openMaterial, sessionId, figures }: { text: string; openMaterial?: (id: string, line?: number) => void; sessionId?: string; figures?: ResultFigure[] }) {
  // 保持链接组件的身份，文本选择更新时不替换正在点击的按钮。
  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => { const target = materialTarget(href); return target && openMaterial ? <button className="text-button pi-citation" onClick={() => openMaterial(target.id, target.line)}>{children}</button> : <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>; },
    p: ({ node, children }) => node?.children.some(child => child.type === "element" && child.tagName === "img") ? <div>{children}</div> : <p>{children}</p>,
    // 图像仍经过会话认证读取；外部图片不触发浏览器向第三方请求。
    img: ({ alt, src }) => { const target = materialTarget(typeof src === "string" ? src : undefined); return target && sessionId ? <ReportFigure sessionId={sessionId} materialId={target.id} title={alt} openMaterial={openMaterial} data={figures === undefined ? undefined : figures.find(figure => figure.materialId === target.id) ?? null} /> : target && openMaterial ? <button className="text-button" onClick={() => openMaterial(target.id)}>{alt || "查看图表"}</button> : <span className="muted">{alt ? `[图片：${alt}]` : "[图片]"}</span>; },
  }), [openMaterial, sessionId, figures]);
  return <div className="markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm, materialReferences]} components={components}>{text}</ReactMarkdown></div>;
}
export function downloadBlob(blob: Blob, name: string) { const url = URL.createObjectURL(blob), anchor = document.createElement("a"); anchor.href = url; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
