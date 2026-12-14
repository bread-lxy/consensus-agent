import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useMedia } from "./layout";
export function ResearchDetails({ details, discussionPending = false }: { details: ReactNode; discussionPending?: boolean }) {
  const compactHeader = useMedia("(max-width: 900px), (max-height: 760px)");
  const [expanded, setExpanded] = useState(!compactHeader && !discussionPending);
  useEffect(() => { if (compactHeader || discussionPending) setExpanded(false); }, [compactHeader, discussionPending]);
  return (
    <section className="research-details-section">
      <button
        type="button"
        className="research-details-toggle"
        aria-expanded={expanded}
        aria-controls="research-details-content"
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronDown
          size={17}
          aria-hidden="true"
          className={expanded ? "chevron-expanded" : ""}
        />
        <span>研究详情</span>
        <span className="research-details-summary" aria-hidden="true">
          研究问题 · 截止时间 · 模型与范围
        </span>
      </button>
      <div
        id="research-details-content"
        className="research-details-content"
        aria-hidden={!expanded}
        hidden={!expanded}
      >
        {details}
      </div>
    </section>
  );
}
