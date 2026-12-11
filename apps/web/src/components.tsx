import { AlertCircle, LoaderCircle } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useEffect, useRef, type ReactNode } from "react";
export function Modal({ children, close }: { children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className="pi-modal" aria-label="模型连接" onCancel={event => { event.preventDefault(); close(); }}>{children}</dialog>;
}
export function Loading({ label = "正在读取…" }: { label?: string }) { return <div className="loading-state" role="status"><LoaderCircle size={18} className="spin" />{label}</div>; }
export function ErrorNotice({ message, retry }: { message: string; retry?: () => void }) { return <div className="error-notice" role="alert"><AlertCircle size={17} /><span>{message}</span>{retry && <button className="text-button" onClick={retry}>重试</button>}</div>; }
export function Markdown({ text }: { text: string }) {
  return <div className="markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
    // 来源图片经材料下载接口查看，正文不自动向第三方发送浏览器请求。
    img: ({ alt }) => <span className="muted">{alt ? `[图片：${alt}]` : "[图片]"}</span>,
  }}>{text}</ReactMarkdown></div>;
}
export function downloadBlob(blob: Blob, name: string) { const url = URL.createObjectURL(blob), anchor = document.createElement("a"); anchor.href = url; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
