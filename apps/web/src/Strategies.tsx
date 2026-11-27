import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitBranch, LoaderCircle, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { api } from "./api";
import { Empty, ErrorNotice, Loading, Markdown, Modal } from "./components";
import { formatDate, messageOf, strategyLabels } from "./model";
import { StrategyEvaluations } from "./StrategyEvaluations";

export function Strategies() {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["strategies"],
    queryFn: api.strategies,
    refetchInterval: 15_000,
  });
  const [open, setOpen] = useState(false);
  const [rationale, setRationale] = useState("");
  const proposal = useMutation({
    mutationFn: () => api.propose(rationale.trim()),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["strategies"] });
      setOpen(false);
      setRationale("");
      toast.success("策略候选已提交");
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (rationale.trim().length >= 10) proposal.mutate();
  };
  return (
    <div className="page strategies-page">
      <header className="page-heading">
        <div>
          <span className="eyebrow">研究方法</span>
          <h1>策略版本</h1>
          <p>查看正在使用的方法、候选调整和已有评估。</p>
        </div>
        <button
          type="button"
          className="button button-primary"
          onClick={() => {
            proposal.reset();
            setOpen(true);
          }}
        >
          <Plus size={17} />
          提出调整
        </button>
      </header>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <ErrorNotice
          message={messageOf(query.error)}
          retry={() => void query.refetch()}
        />
      ) : !query.data.strategies.length ? (
        <Empty title="尚无策略版本">
          策略创建后，将在这里保存其指令、依据和评估。
        </Empty>
      ) : (
        <div className="strategy-list">
          {[...query.data.strategies]
            .sort((a, b) =>
              a.status === "active"
                ? -1
                : b.status === "active"
                  ? 1
                  : Date.parse(b.createdAt) - Date.parse(a.createdAt),
            )
            .map((strategy) => (
              <article className="strategy-item" key={strategy.id}>
                <header>
                  <GitBranch size={18} />
                  <div>
                    <h2>{strategy.name}</h2>
                    <p>
                      {strategy.id} · {formatDate(strategy.createdAt, true)}
                      {strategy.parentId ? ` · 基于 ${strategy.parentId}` : ""}
                    </p>
                  </div>
                  <span
                    className={`small-tag ${strategy.status === "active" ? "tag-accent" : ""}`}
                  >
                    {strategyLabels[strategy.status]}
                  </span>
                </header>
                {strategy.rationale && (
                  <div className="strategy-rationale">
                    <span className="field-caption">调整依据</span>
                    <Markdown text={strategy.rationale} />
                  </div>
                )}
                <details className="strategy-details">
                  <summary>查看策略指令</summary>
                  <pre>{strategy.instructions}</pre>
                </details>
                {strategy.evaluation && (
                  <details className="strategy-details">
                    <summary>查看评估记录</summary>
                    <dl className="evaluation-properties">
                      {Object.entries(strategy.evaluation).map(
                        ([key, value]) => (
                          <div key={key}>
                            <dt>{key}</dt>
                            <dd>
                              {typeof value === "string" ||
                              typeof value === "number"
                                ? String(value)
                                : JSON.stringify(value, null, 2)}
                            </dd>
                          </div>
                        ),
                      )}
                    </dl>
                  </details>
                )}
                <StrategyEvaluations strategy={strategy} />
              </article>
            ))}
        </div>
      )}
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="提出策略调整"
        description="说明研究中出现的问题，以及建议调整的依据。"
      >
        <form onSubmit={submit} className="form-stack">
          <label className="field">
            调整依据
            <textarea
              rows={7}
              value={rationale}
              onChange={(event) => setRationale(event.target.value)}
              minLength={5}
              maxLength={4000}
              required
              placeholder="哪些研究步骤需要改进？已有证据或评估发现了什么问题？"
            />
          </label>
          <p className="field-hint">候选策略将在评估后决定是否采用。</p>
          {proposal.isError && (
            <ErrorNotice message={messageOf(proposal.error)} />
          )}
          <footer className="form-actions">
            <button
              type="button"
              className="button button-quiet"
              disabled={proposal.isPending}
              onClick={() => setOpen(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="button button-primary"
              disabled={proposal.isPending || rationale.trim().length < 5}
            >
              {proposal.isPending && (
                <LoaderCircle size={16} className="spin" />
              )}
              {proposal.isPending ? "正在提交…" : "提交候选"}
            </button>
          </footer>
        </form>
      </Modal>
    </div>
  );
}
