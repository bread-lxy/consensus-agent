import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  CircleHelp,
  GitBranch,
  LoaderCircle,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { api } from "./api";
import { Empty, ErrorNotice, Loading, Markdown, Modal } from "./components";
import { formatDate, messageOf, strategyLabels } from "./model";
import { StrategyEvaluations } from "./StrategyEvaluations";

const qualityDimensions = [
  ["证据可追溯性", "关键论断能回到公开原文，引用对象、时间和条件一致。"],
  [
    "共识样本完整性",
    "先说明采样范围，再按具体命题整理独立主体，保留样本限制。",
  ],
  ["判断的证据结构", "待验证判断绑定明确共识、支持证据和最强相反证据。"],
  ["可验证条件", "每项非共识判断都写出未来可以观察的失败条件和验证日期。"],
  [
    "时间与口径一致",
    "区分发布时间、事件期间、预测期间、指标、单位和统计范围。",
  ],
  ["报告引用结构", "报告中的事实、解释和预测分别表达，并能定位到相关来源。"],
] as const;

function QualityChecks() {
  return (
    <section
      className="method-section quality-checks"
      aria-labelledby="quality-checks-title"
    >
      <div className="method-section-heading">
        <div>
          <span className="eyebrow">研究质量指标（RSI）</span>
          <h2 id="quality-checks-title">每份研究都会检查六个维度</h2>
        </div>
        <span className="method-status">
          <ShieldCheck size={15} />
          交付前检查
        </span>
      </div>
      <p className="method-intro">
        RSI
        检查研究中的证据、共识、判断、时间口径、引用和独立评审是否满足当前研究标准。分数反映研究记录的完整程度，不代表市场预测结果。
      </p>
      <div className="quality-version">
        <span>当前 RSI 标准</span>
        <strong>research-integrity-v2</strong>
        <small>
          程序检查负责核对结构和引用；独立评审在隔离上下文中阅读报告与证据。
        </small>
      </div>
      <div className="quality-dimension-list">
        {qualityDimensions.map(([title, description], index) => (
          <article className="quality-dimension" key={title}>
            <span className="quality-index">
              {String(index + 1).padStart(2, "0")}
            </span>
            <div>
              <h3>{title}</h3>
              <p>{description}</p>
            </div>
            <CheckCircle2 size={16} aria-label="已配置此检查" />
          </article>
        ))}
      </div>
      <details className="method-details">
        <summary>
          <CircleHelp size={14} />
          这项检查如何影响报告
        </summary>
        <p>
          程序检查会先核对引用、日期、数值和跨任务关系；独立评审再阅读当前报告和已保存的证据。发现问题时，报告会保留问题、依据和未解决缺口，修订后重新检查。
        </p>
      </details>
    </section>
  );
}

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
      toast.success("候选改进已提交");
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (rationale.trim().length >= 10) proposal.mutate();
  };
  return (
    <div className="page strategies-page">
      <header className="page-heading method-page-heading">
        <div>
          <span className="eyebrow">研究设置</span>
          <h1>研究方法与评估</h1>
          <p>查看当前研究方法、RSI 核查标准，以及已经提出的改进。</p>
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
          提出改进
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
        <Empty title="研究方法尚未建立">
          方法建立后，系统会在这里显示当前方法和 RSI 核查标准。
        </Empty>
      ) : (
        <>
          {query.data.strategies
            .filter((strategy) => strategy.status === "active")
            .map((strategy) => (
              <section className="method-card current-method" key={strategy.id}>
                <header className="method-card-header">
                  <div className="method-card-icon" aria-hidden="true">
                    <GitBranch size={18} />
                  </div>
                  <div>
                    <span className="field-caption">当前研究方法</span>
                    <h2>{strategy.name}</h2>
                    <p>
                      启用时间 {formatDate(strategy.createdAt)}
                      {strategy.parentId ? " · 基于已有方法调整" : ""}
                    </p>
                  </div>
                  <span className="small-tag tag-accent">正在使用</span>
                </header>
                {strategy.rationale && (
                  <div className="method-rationale">
                    <span className="field-caption">采用依据</span>
                    <Markdown text={strategy.rationale} />
                  </div>
                )}
                <dl className="method-rules">
                  <div>
                    <dt>研究步骤</dt>
                    <dd>
                      明确范围 → 采集公开资料 → 固定共识 → 形成待验证判断 →
                      核查报告
                    </dd>
                  </div>
                  <div>
                    <dt>来源处理</dt>
                    <dd>
                      保留发布者、日期、原文摘录、内容指纹和获取时间；区分初始采样与定向查证。
                    </dd>
                  </div>
                  <div>
                    <dt>共识冻结</dt>
                    <dd>
                      先固定命题、采样规则和主体分母，再检索相反证据；转载内容不重复计数。
                    </dd>
                  </div>
                  <div>
                    <dt>待验证判断</dt>
                    <dd>
                      必须写明偏离的共识、作用机制、支持与相反证据、预测内容和失败条件。
                    </dd>
                  </div>
                  <div>
                    <dt>独立核查</dt>
                    <dd>
                      程序检查与隔离上下文中的独立评审分别保存，发现问题后保留修订记录。
                    </dd>
                  </div>
                </dl>
                <details className="method-details">
                  <summary>查看完整方法说明与维护信息</summary>
                  <p>
                    Agent
                    会先明确研究范围，保存多源公开资料，再分别整理共识与分歧。完成报告后，系统会执行程序检查和独立评审；方法调整必须经过实际任务对照评测。
                  </p>
                  <pre>{strategy.instructions}</pre>
                  <dl className="maintenance-details">
                    <div>
                      <dt>方法编号</dt>
                      <dd>{strategy.id}</dd>
                    </div>
                    <div>
                      <dt>上级方法</dt>
                      <dd>{strategy.parentId ?? "无"}</dd>
                    </div>
                  </dl>
                </details>
              </section>
            ))}

          <QualityChecks />

          <section
            className="method-section improvements-section"
            aria-labelledby="improvements-title"
          >
            <div className="method-section-heading">
              <div>
                <span className="eyebrow">方法改进</span>
                <h2 id="improvements-title">候选改进与评测记录</h2>
              </div>
              <span className="method-count">
                {
                  query.data.strategies.filter(
                    (strategy) => strategy.status === "candidate",
                  ).length
                }{" "}
                项候选
              </span>
            </div>
            <p className="method-intro">
              候选改进不会自动影响正在进行的研究。只有完成固定任务集的对照评测，并满足启用条件，才可以替换当前方法。
            </p>
            <div className="strategy-list">
              {[...query.data.strategies]
                .filter((strategy) => strategy.status !== "active")
                .sort(
                  (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
                )
                .map((strategy) => (
                  <article className="strategy-item" key={strategy.id}>
                    <header>
                      <GitBranch size={18} />
                      <div>
                        <h3>{strategy.name}</h3>
                        <p>
                          {strategy.status === "candidate"
                            ? "提出于 " + formatDate(strategy.createdAt, true)
                            : strategyLabels[strategy.status] +
                              " · " +
                              formatDate(strategy.createdAt, true)}
                        </p>
                      </div>
                      <span
                        className={
                          "small-tag " +
                          (strategy.status === "candidate" ? "tag-accent" : "")
                        }
                      >
                        {strategyLabels[strategy.status]}
                      </span>
                    </header>
                    {strategy.rationale && (
                      <div className="strategy-rationale">
                        <span className="field-caption">改进依据</span>
                        <Markdown text={strategy.rationale} />
                      </div>
                    )}
                    <details className="strategy-details">
                      <summary>查看方法细节</summary>
                      <pre>{strategy.instructions}</pre>
                    </details>
                    {strategy.evaluation && (
                      <details className="strategy-details">
                        <summary>查看已有评估记录</summary>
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
              {query.data.strategies.filter(
                (strategy) => strategy.status !== "active",
              ).length === 0 && (
                <p className="method-empty">
                  目前没有候选改进。当前方法继续用于新研究。
                </p>
              )}
            </div>
          </section>
        </>
      )}
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="提出研究方法改进"
        description="说明研究中出现的问题，以及建议调整的依据。"
      >
        <form onSubmit={submit} className="form-stack">
          <label className="field">
            改进依据
            <textarea
              rows={7}
              value={rationale}
              onChange={(event) => setRationale(event.target.value)}
              minLength={10}
              maxLength={4000}
              required
              placeholder="哪些研究步骤需要改进？已有证据或质量检查发现了什么问题？"
            />
          </label>
          <p className="field-hint">
            提交后会形成候选改进。它需要经过固定任务集的对照评测，满足条件后才可能启用。
          </p>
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
              disabled={proposal.isPending || rationale.trim().length < 10}
            >
              {proposal.isPending && (
                <LoaderCircle size={16} className="spin" />
              )}
              {proposal.isPending ? "正在提交…" : "提交候选改进"}
            </button>
          </footer>
        </form>
      </Modal>
    </div>
  );
}
