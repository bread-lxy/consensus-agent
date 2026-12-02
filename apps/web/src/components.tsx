import type { Evidence, TaskStatus } from "@consensus/contracts";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUpRight,
  ChevronDown,
  Copy,
  FileSearch,
  LoaderCircle,
  X,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useState,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { api } from "./api";
import { IconButton } from "./components/ui/button";
import { Dialog } from "./components/ui/dialog";
import { formatDate, statusLabels } from "./model";
import { ReportFigure } from "./ReportFigure";
import { remarkEvidence } from "./remarkEvidence";
import { remarkFigures } from "./remarkFigures";
import { remarkImageLinks } from "./remarkImageLinks";
import "./TechnicalFailure.css";

export function Loading({ label = "正在读取…" }: { label?: string }) {
  return (
    <div className="loading-state" role="status">
      <LoaderCircle size={18} className="spin" />
      <span>{label}</span>
    </div>
  );
}
export function ErrorNotice({
  message,
  retry,
}: {
  message: string;
  retry?: () => void;
}) {
  return (
    <div className="error-notice" role="alert">
      <AlertCircle size={17} />
      <span>{message}</span>
      {retry && (
        <button type="button" className="text-button" onClick={retry}>
          重新读取
        </button>
      )}
    </div>
  );
}
export function TechnicalFailure({
  detail,
  retry,
  retrying = false,
}: {
  detail: string;
  retry?: () => void;
  retrying?: boolean;
}) {
  const detailsId = useId();
  const [expandedDetail, setExpandedDetail] = useState<string | null>(null);
  const expanded = expandedDetail === detail;
  let structured: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(detail);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      structured = parsed as Record<string, unknown>;
  } catch {
    structured = null;
  }
  const structuredMessage =
    structured && typeof structured.message === "string"
      ? structured.message
      : "";
  const signalReason =
    structured?.details &&
    typeof structured.details === "object" &&
    !Array.isArray(structured.details) &&
    typeof (structured.details as Record<string, unknown>).signalReason ===
      "string"
      ? (structured.details as Record<string, unknown>).signalReason
      : "";
  const incompleteAbortRecord =
    structuredMessage === "研究执行已中断" &&
    signalReason === structuredMessage;
  const failureDetails =
    structured?.details &&
    typeof structured.details === "object" &&
    !Array.isArray(structured.details)
      ? (structured.details as Record<string, unknown>)
      : null;
  const runtimeError =
    failureDetails?.runtimeError &&
    typeof failureDetails.runtimeError === "object" &&
    !Array.isArray(failureDetails.runtimeError)
      ? (failureDetails.runtimeError as Record<string, unknown>)
      : null;
  const lastOperation =
    failureDetails?.lastOperation &&
    typeof failureDetails.lastOperation === "object" &&
    !Array.isArray(failureDetails.lastOperation)
      ? (failureDetails.lastOperation as Record<string, unknown>)
      : null;
  const readableReason = incompleteAbortRecord
    ? "本轮只记录了中断状态，没有保存底层运行时的具体错误；请展开错误详情查看已记录的执行事件，重新研究会使用新的诊断记录。"
    : structuredMessage || detail.trim() || "运行过程中出现未知错误。";
  return (
    <section className="technical-failure failure-disclosure">
      <div className="failure-heading">
        <button
          type="button"
          className="failure-toggle"
          aria-label={expanded ? "收起错误详情" : "展开错误详情"}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpandedDetail(expanded ? null : detail)}
        >
          <AlertCircle size={16} aria-hidden="true" />
          <span className="failure-preview" role="alert">
            本轮工作未完成：<span>{readableReason}</span>
          </span>
          <span className="failure-toggle-label">
            {expanded ? "收起" : "详情"}
          </span>
          <ChevronDown
            size={15}
            className="failure-chevron"
            aria-hidden="true"
          />
        </button>
        {retry && (
          <button
            type="button"
            className="text-button failure-retry"
            onClick={retry}
            disabled={retrying}
          >
            {retrying && <LoaderCircle size={14} className="spin" />}
            继续研究
          </button>
        )}
      </div>
      {expanded && (
        <section
          id={detailsId}
          className="failure-body"
          aria-label="错误详情"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must be able to scroll the bounded diagnostic region.
          tabIndex={0}
        >
          <p className="failure-reason">{readableReason}</p>
          {structured && (
            <dl className="failure-summary">
              {typeof structured.code === "string" && (
                <div>
                  <dt>错误代码</dt>
                  <dd>{structured.code}</dd>
                </div>
              )}
              {typeof structured.phase === "string" && (
                <div>
                  <dt>失败阶段</dt>
                  <dd>{structured.phase}</dd>
                </div>
              )}
              {typeof structured.operationLabel === "string" &&
                structured.operationLabel && (
                  <div>
                    <dt>失败操作</dt>
                    <dd>{structured.operationLabel}</dd>
                  </div>
                )}
              {typeof structured.lastSuccessfulOperation === "string" &&
                structured.lastSuccessfulOperation && (
                  <div>
                    <dt>最后成功</dt>
                    <dd>{structured.lastSuccessfulOperation}</dd>
                  </div>
                )}
              {typeof structured.message === "string" && (
                <div>
                  <dt>原因</dt>
                  <dd>{structured.message}</dd>
                </div>
              )}
              {runtimeError && (
                <div>
                  <dt>运行时错误</dt>
                  <dd>
                    {String(runtimeError.method ?? "运行时事件")}
                    {typeof runtimeError.details === "object"
                      ? ` · ${JSON.stringify(runtimeError.details)}`
                      : ""}
                  </dd>
                </div>
              )}
              {lastOperation && (
                <div>
                  <dt>最后操作</dt>
                  <dd>
                    {typeof lastOperation.command === "string"
                      ? lastOperation.command
                      : typeof lastOperation.method === "string"
                        ? lastOperation.method
                        : JSON.stringify(lastOperation)}
                  </dd>
                </div>
              )}
              {typeof structured.retryable === "boolean" && (
                <div>
                  <dt>是否可以重试</dt>
                  <dd>
                    {structured.retryable ? "可以重试" : "需要先处理原因"}
                  </dd>
                </div>
              )}
            </dl>
          )}
          <details className="failure-raw">
            <summary>原始错误记录</summary>
            <pre>{detail}</pre>
          </details>
        </section>
      )}
    </section>
  );
}
export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <FileSearch size={30} strokeWidth={1.3} />
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}
export function StatusTag({ status }: { status: TaskStatus }) {
  return (
    <span className={`status-tag status-${status}`}>
      <span className="status-dot" />
      {statusLabels[status]}
    </span>
  );
}
export function safeExternalUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
type MarkdownEvidence = {
  evidence: Evidence[];
  onEvidence?: (item: Evidence) => void;
  onArtifact?: (id: string) => void;
};
const MarkdownEvidenceContext = createContext<MarkdownEvidence>({
  evidence: [],
});

// Stable component types preserve table scrolling and citation focus during live updates.
const markdownComponents: Components = {
  figure: function ResearchFigureBlock({ node, children }) {
    const { evidence, onEvidence } = useContext(MarkdownEvidenceContext);
    const id = node?.properties["data-research-figure"];
    return typeof id === "string" ? (
      <ReportFigure
        id={id}
        taskId={evidence[0]?.taskId}
        evidence={evidence}
        onEvidence={onEvidence}
      />
    ) : (
      <figure>{children}</figure>
    );
  },
  a: function CitationLink({ href, children }) {
    const { evidence, onEvidence, onArtifact } = useContext(
      MarkdownEvidenceContext,
    );
    if (
      onArtifact &&
      href &&
      (href.startsWith("#artifact=") ||
        href.startsWith("?artifact=") ||
        href.startsWith("#/research/"))
    ) {
      const query = href.startsWith("#/research/")
        ? new URL(href.slice(1), "https://workspace.invalid").search
        : href.slice(1);
      const artifactId = new URLSearchParams(query).get("artifact");
      if (artifactId)
        return (
          <button
            type="button"
            className="text-button"
            onClick={() => onArtifact(artifactId)}
          >
            {children}
          </button>
        );
    }
    if (href?.startsWith("#evidence:")) {
      const id = href.slice("#evidence:".length);
      const item = evidence.find(
        (source) => source.id.toLowerCase() === id.toLowerCase(),
      );
      return item && onEvidence ? (
        <button
          type="button"
          className="reference-button inline-reference"
          onClick={() => onEvidence(item)}
          title={item.title}
        >
          {children}
        </button>
      ) : (
        <span className="missing-reference">{children}</span>
      );
    }
    const safe = href?.startsWith("#") ? href : safeExternalUrl(href);
    return safe ? (
      <a
        href={safe}
        target={safe.startsWith("#") ? undefined : "_blank"}
        rel="noopener noreferrer"
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    );
  },
  img: ({ alt }) => <span className="muted">{alt || "图片来源不可用"}</span>,
  table: ({ children }) => (
    <section
      className="markdown-table"
      aria-label="数据表格，可横向滚动"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: 横向滚动的表格需要让键盘用户移入焦点。
      tabIndex={0}
    >
      <table>{children}</table>
    </section>
  ),
};

export function Markdown({
  text,
  className = "",
  evidence = [],
  onEvidence,
  onArtifact,
}: {
  text: string;
  className?: string;
  evidence?: Evidence[];
  onEvidence?: (item: Evidence) => void;
  onArtifact?: (id: string) => void;
}) {
  return (
    <MarkdownEvidenceContext.Provider
      value={{ evidence, onEvidence, onArtifact }}
    >
      <div className={`markdown ${className}`}>
        <ReactMarkdown
          remarkPlugins={[
            remarkGfm,
            remarkImageLinks,
            remarkFigures,
            [remarkEvidence, { evidence }],
          ]}
          components={markdownComponents}
        >
          {text}
        </ReactMarkdown>
      </div>
    </MarkdownEvidenceContext.Provider>
  );
}

export function EvidenceRefs({
  ids,
  evidence,
  open,
  label = "依据",
}: {
  ids: string[];
  evidence: Evidence[];
  open: (item: Evidence) => void;
  label?: string;
}) {
  if (!ids.length)
    return <span className="muted evidence-empty">{label}尚未关联</span>;
  return (
    <div className="evidence-refs">
      <span className="muted">{label}</span>
      {ids.map((id) => {
        const index = evidence.findIndex((item) => item.id === id);
        const item = evidence[index];
        return item ? (
          <button
            type="button"
            key={id}
            className="reference-button"
            title={item.title}
            onClick={() => open(item)}
          >
            证据 {index + 1}
          </button>
        ) : (
          <span key={id} className="muted">
            证据未提供
          </span>
        );
      })}
    </div>
  );
}
export function EvidenceReader({
  evidence,
  close,
}: {
  evidence: Evidence | null;
  close: () => void;
}) {
  const full = useQuery({
    queryKey: ["evidence", evidence?.taskId, evidence?.id],
    queryFn: () => {
      if (!evidence) throw new Error("未选择证据。");
      return api.evidence(evidence.taskId, evidence.id);
    },
    enabled: Boolean(evidence),
    staleTime: 60_000,
  });
  if (!evidence) return null;
  const url = safeExternalUrl(evidence.url);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(full.data?.content ?? "");
      toast.success("已复制原文");
    } catch {
      toast.error("未能复制，请直接选择原文。");
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="evidence-sheet">
          <header className="sheet-header">
            <div>
              <span className="eyebrow">证据原文</span>
              <Dialog.Title>{evidence.title}</Dialog.Title>
              <Dialog.Description>
                {evidence.publisher || "未标注发布者"} · 读取于{" "}
                {formatDate(evidence.retrievedAt, true)}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <IconButton
                type="button"
                className="icon-button"
                aria-label="关闭证据"
              >
                <X size={19} />
              </IconButton>
            </Dialog.Close>
          </header>
          <div className="sheet-body">
            <dl className="source-details">
              <div>
                <dt>发布时间</dt>
                <dd>{formatDate(evidence.publishedAt, true)}</dd>
              </div>
              <div>
                <dt>研究用途</dt>
                <dd>{evidence.directed ? "定向检索" : "初始采样"}</dd>
              </div>
              <div>
                <dt>来源分组</dt>
                <dd>{evidence.sourceGroup || "未标注"}</dd>
              </div>
              <div>
                <dt>资料类型</dt>
                <dd>
                  {{ web: "网页", pdf: "PDF", data: "数据" }[evidence.kind]}
                </dd>
              </div>
            </dl>
            {url && (
              <a
                className="source-url"
                href={url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {evidence.url}
                <ArrowUpRight size={15} />
              </a>
            )}
            {evidence.excerpt && (
              <details
                className="source-excerpt"
                open={evidence.excerpt.length <= 320}
              >
                <summary>摘录</summary>
                <blockquote>{evidence.excerpt}</blockquote>
              </details>
            )}
            <div className="section-heading">
              <h3>保存的原文</h3>
              <button
                type="button"
                className="text-button"
                onClick={() => void copy()}
                disabled={!full.data?.content}
              >
                <Copy size={14} />
                复制
              </button>
            </div>
            {full.isPending ? (
              <Loading label="正在读取原文…" />
            ) : full.isError ? (
              <ErrorNotice
                message={full.error.message}
                retry={() => void full.refetch()}
              />
            ) : full.data?.content ? (
              <pre className="source-content">{full.data.content}</pre>
            ) : (
              <p className="muted">
                此条证据尚未保存完整原文，可通过来源链接核对。
              </p>
            )}
            <details className="technical-details">
              <summary>来源记录</summary>
              <dl>
                <dt>内容指纹</dt>
                <dd>{evidence.contentHash || "未提供"}</dd>
                <dt>证据编号</dt>
                <dd>{evidence.id}</dd>
              </dl>
            </details>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  wide = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className={`dialog-content ${wide ? "dialog-wide" : ""}`}
        >
          <div className="dialog-heading">
            <div>
              <Dialog.Title>{title}</Dialog.Title>
              <Dialog.Description>{description}</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <IconButton
                type="button"
                className="icon-button"
                aria-label="关闭窗口"
              >
                <X size={19} />
              </IconButton>
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
