import type { Evidence } from "@consensus/contracts";
import * as Tabs from "@radix-ui/react-tabs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Download,
  LoaderCircle,
  Play,
  RefreshCw,
  Square,
} from "lucide-react";
import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { api, downloadExport, type ExportFormat } from "./api";
import {
  Empty,
  ErrorNotice,
  EvidenceReader,
  Loading,
  Markdown,
  StatusTag,
} from "./components";
import {
  busyStatuses,
  formatDate,
  messageOf,
  phaseLabel,
  resumableStatuses,
} from "./model";
import { ResearchProcess } from "./ResearchProcess";
import {
  ConsensusView,
  EvidenceView,
  HypothesesView,
  RevisionsView,
} from "./ResearchViews";
import { useResearchEvents } from "./useResearchEvents";

const views = [
  "process",
  "evidence",
  "consensus",
  "hypotheses",
  "report",
  "revisions",
] as const;

export function ResearchDetail() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [downloading, setDownloading] = useState(false);
  const task = useQuery({
    queryKey: ["research", id],
    queryFn: () => api.bundle(id),
    enabled: Boolean(id),
    refetchInterval: (query) => {
      const status = query.state.data?.task.status;
      return status &&
        (busyStatuses.has(status) || status.startsWith("waiting"))
        ? 8_000
        : false;
    },
  });
  const stream = useResearchEvents(id);
  const action = useMutation({
    mutationFn: (kind: "cancel" | "resume") =>
      kind === "cancel" ? api.cancel(id) : api.resume(id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["research", id] });
      void client.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (error) => toast.error(messageOf(error)),
  });
  if (task.isPending)
    return (
      <div className="page">
        <Loading label="正在读取研究…" />
      </div>
    );
  if (task.isError || !task.data)
    return (
      <div className="page">
        <Link className="back-link" to="/research">
          <ArrowLeft size={15} />
          研究任务
        </Link>
        <ErrorNotice
          message={messageOf(task.error)}
          retry={() => void task.refetch()}
        />
      </div>
    );
  const bundle = task.data;
  const research = bundle.task;
  const selected = params.get("view") ?? "process";
  const view = views.includes(selected as (typeof views)[number])
    ? selected
    : "process";
  const exportFile = async () => {
    setDownloading(true);
    try {
      await downloadExport(id, format, research.title);
      toast.success("文件已准备下载");
    } catch (error) {
      toast.error(messageOf(error));
    } finally {
      setDownloading(false);
    }
  };
  return (
    <div className="research-detail">
      <header className="detail-header">
        <Link className="back-link" to="/research">
          <ArrowLeft size={15} />
          研究任务
        </Link>
        <div className="detail-title-row">
          <h1>{research.title}</h1>
          <StatusTag status={research.status} />
        </div>
        <details className="research-question">
          <summary>研究问题与范围</summary>
          <p>{research.question}</p>
        </details>
        <div className="detail-meta">
          <span>信息截止 {formatDate(research.asOf, true)}</span>
          <span>版本 {research.revision}</span>
          <span>{phaseLabel(research.phase)}</span>
          <span>策略 {research.strategyVersion}</span>
        </div>
        <div className="detail-actions">
          <div>
            {(busyStatuses.has(research.status) ||
              research.status.startsWith("waiting")) && (
              <button
                type="button"
                className="button button-quiet"
                disabled={action.isPending}
                onClick={() => action.mutate("cancel")}
              >
                <Square size={14} />
                停止研究
              </button>
            )}
            {resumableStatuses.has(research.status) && (
              <button
                type="button"
                className="button button-primary"
                disabled={action.isPending}
                onClick={() => action.mutate("resume")}
              >
                {action.isPending ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <Play size={15} />
                )}
                继续研究
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              title="刷新研究"
              aria-label="刷新研究"
              onClick={() => void task.refetch()}
            >
              <RefreshCw size={16} className={task.isFetching ? "spin" : ""} />
            </button>
          </div>
          <div className="export-control">
            <label className="sr-only" htmlFor="export-format">
              导出格式
            </label>
            <select
              id="export-format"
              value={format}
              onChange={(event) =>
                setFormat(event.target.value as ExportFormat)
              }
            >
              <option value="markdown">Markdown</option>
              <option value="json">完整 JSON</option>
              <option value="csv">CSV</option>
              <option value="pdf">PDF</option>
            </select>
            <button
              type="button"
              className="button button-quiet"
              disabled={downloading}
              onClick={() => void exportFile()}
            >
              {downloading ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Download size={15} />
              )}
              导出
            </button>
          </div>
        </div>
        {research.error && <ErrorNotice message={research.error} />}
      </header>
      <Tabs.Root
        value={view}
        onValueChange={(value) => setParams({ view: value }, { replace: true })}
        className="research-tabs"
      >
        <Tabs.List className="tab-list" aria-label="研究内容">
          <Tabs.Trigger value="process">研究过程</Tabs.Trigger>
          <Tabs.Trigger value="evidence">
            证据<span>{bundle.evidence.length}</span>
          </Tabs.Trigger>
          <Tabs.Trigger value="consensus">
            共识<span>{bundle.consensus.length}</span>
          </Tabs.Trigger>
          <Tabs.Trigger value="hypotheses">
            洞察<span>{bundle.hypotheses.length}</span>
          </Tabs.Trigger>
          <Tabs.Trigger value="report">研究报告</Tabs.Trigger>
          <Tabs.Trigger value="revisions">
            修订记录<span>{bundle.assessments.length}</span>
          </Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value="process">
          <ResearchProcess
            key={id}
            task={research}
            evidence={bundle.evidence}
            openEvidence={setEvidence}
            stream={stream}
          />
        </Tabs.Content>
        <Tabs.Content value="evidence">
          <EvidenceView bundle={bundle} openEvidence={setEvidence} />
        </Tabs.Content>
        <Tabs.Content value="consensus">
          <ConsensusView bundle={bundle} openEvidence={setEvidence} />
        </Tabs.Content>
        <Tabs.Content value="hypotheses">
          <HypothesesView bundle={bundle} openEvidence={setEvidence} />
        </Tabs.Content>
        <Tabs.Content value="report">
          {research.reportMarkdown ? (
            <article className="report-page">
              <header className="report-meta">
                <span>研究报告 · 版本 {research.revision}</span>
                <time dateTime={research.updatedAt}>
                  更新于 {formatDate(research.updatedAt, true)}
                </time>
              </header>
              <Markdown
                text={research.reportMarkdown}
                evidence={bundle.evidence}
                onEvidence={setEvidence}
              />
            </article>
          ) : (
            <Empty title="报告尚未生成">
              研究结果形成后，报告将显示在这里，也可通过上方按钮导出。
            </Empty>
          )}
        </Tabs.Content>
        <Tabs.Content value="revisions">
          <RevisionsView bundle={bundle} openEvidence={setEvidence} />
        </Tabs.Content>
      </Tabs.Root>
      <EvidenceReader evidence={evidence} close={() => setEvidence(null)} />
    </div>
  );
}
