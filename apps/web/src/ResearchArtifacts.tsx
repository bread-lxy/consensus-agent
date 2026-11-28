import type {
  ArtifactSelection,
  ConversationState,
  Evidence,
  ResearchBundle,
  ResearchDelivery,
} from "@consensus/contracts";
import { ArrowUpRight, CheckCheck, FileText, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Empty, Markdown } from "./components";
import { artifactLabels } from "./conversation";
import { formatDate } from "./model";
import {
  ConsensusView,
  EvidenceView,
  HypothesesView,
  RevisionsView,
} from "./ResearchViews";

export type ArtifactTarget =
  | "overview"
  | "report"
  | "consensus"
  | "hypotheses"
  | "evidence"
  | "revisions"
  | `delivery:${string}`;
export type SelectionRequest = {
  selection: ArtifactSelection;
  instruction: string;
  title: string;
};

const views = [
  { id: "report", title: "研究报告", detail: "结论、依据与研究边界" },
  {
    id: "consensus",
    title: "主要观点与分歧",
    detail: "不同主体对同一命题的看法",
  },
  { id: "hypotheses", title: "待验证判断", detail: "偏离共识的依据与验证条件" },
  { id: "evidence", title: "资料来源", detail: "公开资料、原文与引用" },
  { id: "revisions", title: "核查情况", detail: "评审意见与待解决问题" },
] as const;

export function DeliveryLink({
  delivery,
  open,
}: {
  delivery: ResearchDelivery;
  open: (target: ArtifactTarget) => void;
}) {
  return (
    <button
      type="button"
      className="delivery-link"
      onClick={() => open(`delivery:${delivery.id}`)}
    >
      <FileText size={17} />
      <span>
        <strong>{delivery.title}</strong>
        <small>
          {artifactLabels[delivery.kind]} · 版本 {delivery.version}
        </small>
      </span>
      <ArrowUpRight size={16} />
    </button>
  );
}

export function ResearchArtifacts({
  target,
  bundle,
  conversation,
  open,
  close,
  openEvidence,
  onSelection,
}: {
  target: ArtifactTarget;
  bundle: ResearchBundle;
  conversation?: ConversationState;
  open: (target: ArtifactTarget) => void;
  close: () => void;
  openEvidence: (evidence: Evidence) => void;
  onSelection: (request: SelectionRequest) => void;
}) {
  const delivery =
    target === "report"
      ? conversation?.deliveries
          .filter(
            (item) =>
              item.kind === "report" &&
              item.contentMarkdown === bundle.task.reportMarkdown,
          )
          .at(-1)
      : target.startsWith("delivery:")
        ? conversation?.deliveries.find((item) => item.id === target.slice(9))
        : undefined;
  const title =
    delivery?.title ??
    views.find((item) => item.id === target)?.title ??
    "研究成果";
  const content = useRef<HTMLDivElement>(null);
  const selectionKey = `${target}:${delivery?.id}:${delivery?.version}`;
  const [selectionValue, setSelectionValue] = useState({
    key: selectionKey,
    text: "",
  });
  const selected =
    selectionValue.key === selectionKey ? selectionValue.text : "";
  useEffect(() => {
    const capture = () => {
      const selection = window.getSelection();
      if (
        selection &&
        content.current?.contains(selection.anchorNode) &&
        content.current.contains(selection.focusNode)
      ) {
        const text = selection.toString().trim();
        setSelectionValue({
          key: selectionKey,
          text: text.length <= 12000 ? text : "",
        });
      }
    };
    document.addEventListener("selectionchange", capture);
    return () => document.removeEventListener("selectionchange", capture);
  }, [selectionKey]);
  const request = (instruction: string) => {
    if (!delivery || !selected) return;
    onSelection({
      selection: {
        artifactId: delivery.id,
        version: delivery.version,
        text: selected,
      },
      instruction,
      title: delivery.title,
    });
    setSelectionValue({ key: selectionKey, text: "" });
  };
  return (
    <aside className="artifact-panel" aria-label="研究成果">
      <header className="artifact-header">
        <div>
          <span className="eyebrow">研究成果</span>
          <h2>{title}</h2>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={close}
          aria-label="关闭成果面板"
        >
          <X size={19} />
        </button>
      </header>
      <nav className="artifact-navigation" aria-label="成果分类">
        <button
          type="button"
          aria-current={target === "overview" ? "page" : undefined}
          onClick={() => open("overview")}
        >
          全部成果
        </button>
        {views.map((view) => (
          <button
            type="button"
            key={view.id}
            aria-current={target === view.id ? "page" : undefined}
            onClick={() => open(view.id)}
          >
            {view.title}
          </button>
        ))}
      </nav>
      <div className="artifact-scroll" ref={content}>
        {target === "overview" && (
          <div className="artifact-overview">
            <p className="muted">
              先阅读报告中的结论，再按需要检查共识、判断和来源。
            </p>
            {conversation?.deliveries.length ? (
              <div className="delivery-list">
                {[...conversation.deliveries].reverse().map((item) => (
                  <div key={item.id}>
                    <DeliveryLink delivery={item} open={open} />
                    <p>{item.summary}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="field-hint">
                阶段成果形成后，会同时出现在对话里和这里。
              </p>
            )}
            <h3>研究材料</h3>
            <div className="artifact-directory">
              {views.map((view) => (
                <button
                  key={view.id}
                  type="button"
                  onClick={() => open(view.id)}
                >
                  <span>
                    <strong>{view.title}</strong>
                    <small>{view.detail}</small>
                  </span>
                  <ArrowUpRight size={16} />
                </button>
              ))}
            </div>
          </div>
        )}
        {target.startsWith("delivery:") &&
          (delivery ? (
            <article className="delivery-document">
              <header className="delivery-meta">
                <span>
                  {artifactLabels[delivery.kind]} · 版本 {delivery.version}
                </span>
                <time dateTime={delivery.createdAt}>
                  {formatDate(delivery.createdAt, true)}
                </time>
              </header>
              <p className="selection-help">
                选中一段内容，可以请助手解释、核查或修改。
              </p>
              <Markdown
                text={delivery.contentMarkdown}
                evidence={bundle.evidence}
                onEvidence={openEvidence}
              />
            </article>
          ) : (
            <Empty title="正在读取交付内容">
              若内容未出现，请刷新研究。历史交付始终指向原始版本。
            </Empty>
          ))}
        {target === "report" && (
          <article className="delivery-document">
            {bundle.task.reportMarkdown ? (
              <>
                <header className="delivery-meta">
                  <span>当前研究报告</span>
                  <time dateTime={bundle.task.updatedAt}>
                    更新于 {formatDate(bundle.task.updatedAt, true)}
                  </time>
                </header>
                {delivery && (
                  <p className="selection-help">
                    选中一段内容，可以请助手解释、核查或修改。
                  </p>
                )}
                {conversation?.deliveries
                  .filter((item) => item.kind === "report")
                  .slice(-1)
                  .map((item) => (
                    <DeliveryLink key={item.id} delivery={item} open={open} />
                  ))}
                <Markdown
                  text={bundle.task.reportMarkdown}
                  evidence={bundle.evidence}
                  onEvidence={openEvidence}
                />
              </>
            ) : (
              <Empty title="报告尚未生成">
                报告形成后，助手会在对话中给出摘要和阅读入口。
              </Empty>
            )}
          </article>
        )}
        {target === "consensus" && (
          <ConsensusView bundle={bundle} openEvidence={openEvidence} />
        )}
        {target === "hypotheses" && (
          <HypothesesView bundle={bundle} openEvidence={openEvidence} />
        )}
        {target === "evidence" && (
          <EvidenceView bundle={bundle} openEvidence={openEvidence} />
        )}
        {target === "revisions" && (
          <RevisionsView bundle={bundle} openEvidence={openEvidence} />
        )}
      </div>
      {delivery && selected && (
        <section className="selection-actions" aria-label="选中文字操作">
          <p>
            已选择 {selected.length} 个字符 · 版本 {delivery.version}
          </p>
          <div>
            <button
              type="button"
              className="button button-quiet"
              onClick={() => request("请解释选中内容的含义和推断依据。")}
            >
              解释
            </button>
            <button
              type="button"
              className="button button-quiet"
              onClick={() =>
                request(
                  "请核查选中内容的事实、来源和推断，说明需要修正的地方。",
                )
              }
            >
              <CheckCheck size={14} />
              核查
            </button>
            <button
              type="button"
              className="button button-primary"
              onClick={() => request("请修改选中内容。我的要求：")}
            >
              提出修改
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="取消文字选择"
              onClick={() => setSelectionValue({ key: selectionKey, text: "" })}
            >
              <X size={14} />
            </button>
          </div>
        </section>
      )}
    </aside>
  );
}
