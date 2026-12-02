import type {
  ConversationState,
  Evidence,
  ResearchBundle,
  ResearchTask,
} from "@consensus/contracts";
import * as Popover from "@radix-ui/react-popover";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Download,
  FileText,
  LoaderCircle,
  Play,
  RefreshCw,
  Square,
} from "lucide-react";
import { useCallback, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { toast } from "sonner";
import { api, downloadExport, type ExportFormat } from "./api";
import {
  ErrorNotice,
  EvidenceReader,
  Loading,
  Modal,
  StatusTag,
  TechnicalFailure,
} from "./components";
import { ResearchLayout } from "./layout";
import {
  busyStatuses,
  formatDate,
  messageOf,
  phaseLabel,
  resumableStatuses,
} from "./model";
import { modelSourceLabel } from "./modelTypes";
import {
  type ArtifactTarget,
  ResearchArtifacts,
  type SelectionRequest,
} from "./ResearchArtifacts";
import { ResearchProcess } from "./ResearchProcess";
import { useResearchEvents } from "./useResearchEvents";

const views = new Set([
  "overview",
  "report",
  "consensus",
  "hypotheses",
  "evidence",
  "revisions",
]);

const researchStages = [
  { id: "scope", label: "研究范围", target: null },
  { id: "evidence", label: "证据资料", target: "evidence" },
  { id: "consensus", label: "共识与分歧", target: "consensus" },
  { id: "hypotheses", label: "待验证判断", target: "hypotheses" },
  { id: "report", label: "报告与核查", target: "report" },
] as const;

function currentResearchStage(
  task: ResearchTask,
  bundle: ResearchBundle,
  conversation?: ConversationState,
) {
  const phase = `${task.phase} ${conversation?.stage ?? ""}`.toLowerCase();
  if (
    task.reportMarkdown.trim() ||
    bundle.assessments.length > 0 ||
    task.status === "completed" ||
    task.status === "completed_with_gaps"
  )
    return 4;
  if (
    bundle.hypotheses.length > 0 ||
    phase.includes("复核") ||
    phase.includes("判断")
  )
    return 3;
  if (bundle.consensus.length > 0 || phase.includes("共识")) return 2;
  if (
    bundle.evidence.length > 0 ||
    phase.includes("采集") ||
    phase.includes("研究") ||
    conversation?.stage === "research"
  )
    return 1;
  return 0;
}

function ResearchStageBar({
  task,
  bundle,
  conversation,
  openArtifact,
}: {
  task: ResearchTask;
  bundle: ResearchBundle;
  conversation?: ConversationState;
  openArtifact: (target: ArtifactTarget) => void;
}) {
  const activeStage = currentResearchStage(task, bundle, conversation);
  return (
    <nav className="research-stage-bar" aria-label="研究阶段">
      {researchStages.map((stage, index) => {
        const state =
          index < activeStage
            ? "complete"
            : index === activeStage
              ? "active"
              : "upcoming";
        const content = (
          <>
            <span className="research-stage-index">
              {index < activeStage ? "✓" : index + 1}
            </span>
            <span>{stage.label}</span>
          </>
        );
        return stage.target ? (
          <button
            type="button"
            key={stage.id}
            className="research-stage"
            data-state={state}
            onClick={() => openArtifact(stage.target as ArtifactTarget)}
          >
            {content}
          </button>
        ) : (
          <span key={stage.id} className="research-stage" data-state={state}>
            {content}
          </span>
        );
      })}
    </nav>
  );
}

export function ResearchDetail() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const eventId = params.get("event");
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [downloading, setDownloading] = useState(false);
  const [selection, setSelection] = useState<SelectionRequest | null>(null);
  const [followUp, setFollowUp] = useState<string | null>(null);
  const clearSelection = useCallback(() => setSelection(null), []);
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
  const conversation = useQuery({
    queryKey: ["conversation", id],
    queryFn: () => api.conversation(id),
    enabled: Boolean(id),
    refetchInterval:
      task.data &&
      (busyStatuses.has(task.data.task.status) ||
        task.data.task.status.startsWith("waiting"))
        ? 8_000
        : false,
  });
  const stream = useResearchEvents(id);
  const eventQuery = useQuery({
    queryKey: ["research-event", id, eventId],
    queryFn: () => api.event(id, eventId ?? ""),
    enabled: Boolean(eventId),
  });
  const action = useMutation({
    mutationFn: (kind: "cancel" | "resume") =>
      kind === "cancel" ? api.cancel(id) : api.resume(id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["research", id] });
      void client.invalidateQueries({ queryKey: ["conversation", id] });
      void client.invalidateQueries({ queryKey: ["tasks"] });
    },
    onError: (error) => toast.error(messageOf(error)),
  });
  const createRelated = useMutation({
    mutationFn: () =>
      api.followUp(id, {
        question: followUp?.trim() ?? "",
        language: task.data?.task.language ?? "zh",
      }),
    onSuccess: ({ task: created }) => {
      setFollowUp(null);
      void client.invalidateQueries({ queryKey: ["tasks"] });
      navigate(`/research/${created.id}`);
    },
  });
  const openArtifact = (target: ArtifactTarget) =>
    setParams(
      target.startsWith("delivery:")
        ? { artifact: target.slice(9) }
        : { view: target },
      { replace: true },
    );
  const closeArtifact = () => setParams({}, { replace: true });
  const openEvent = (nextEventId: string) => {
    const next = new URLSearchParams(params);
    next.set("event", nextEventId);
    setParams(next, { replace: true });
  };
  const closeEvent = () => {
    const next = new URLSearchParams(params);
    next.delete("event");
    setParams(next, { replace: true });
  };
  const selected = params.get("view");
  const target: ArtifactTarget | null = params.get("artifact")
    ? `delivery:${params.get("artifact")}`
    : selected && views.has(selected)
      ? (selected as ArtifactTarget)
      : null;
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
  const waitingForUser =
    conversation.data?.pendingQuestionId ||
    conversation.data?.stage === "awaiting_plan";
  const latestRun = conversation.data?.runs
    .slice()
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
  const executionActive =
    busyStatuses.has(research.status) ||
    conversation.data?.runs.some((run) => run.status === "running");
  const currentFailure =
    !executionActive &&
    ["failed", "interrupted", "waiting_provider", "cancelled"].includes(
      research.status,
    );
  // A resumed task retains historical failures in its conversation. The page
  // banner describes only the current task; each old run keeps its own details.
  const failureDetail = currentFailure
    ? latestRun?.failure &&
      (latestRun.status === "failed" || latestRun.status === "interrupted")
      ? JSON.stringify(latestRun.failure, null, 2)
      : research.error
    : null;
  return (
    <div className="research-detail collaboration-detail">
      <ResearchLayout
        toolbar={(detailsSection) => (
          <header className="detail-header">
            <div className="detail-navigation">
              <Link className="back-link" to="/research">
                <ArrowLeft size={15} />
                研究任务
              </Link>
              {research.parentTaskId && (
                <Link
                  className="back-link"
                  to={`/research/${research.parentTaskId}`}
                >
                  查看原研究
                </Link>
              )}
            </div>
            <div className="detail-title-row">
              <h1>{research.title}</h1>
              <StatusTag status={research.status} />
            </div>
            {detailsSection}
            <div className="detail-actions">
              <div className="task-menu-actions compact-task-actions">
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
                {resumableStatuses.has(research.status) &&
                  !conversation.isPending &&
                  !waitingForUser && (
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={action.isPending}
                      onClick={() => action.mutate("resume")}
                    >
                      <Play size={15} />
                      继续研究
                    </button>
                  )}
                <button
                  type="button"
                  className="button button-quiet"
                  onClick={() => setFollowUp("")}
                >
                  创建关联研究
                </button>
              </div>
              <div>
                <button
                  type="button"
                  className="icon-button"
                  title="刷新研究"
                  aria-label="刷新研究"
                  onClick={() => {
                    void task.refetch();
                    void conversation.refetch();
                  }}
                >
                  <RefreshCw
                    size={16}
                    className={task.isFetching ? "spin" : ""}
                  />
                </button>
                <button
                  type="button"
                  className="button button-primary"
                  onClick={() => openArtifact("overview")}
                >
                  <FileText size={15} />
                  查看成果
                </button>
                <Popover.Root>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      className="export-trigger"
                      aria-label="导出研究"
                    >
                      <Download size={15} />
                      <span>导出</span>
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content
                      className="export-control export-popover"
                      sideOffset={8}
                      align="end"
                      collisionPadding={12}
                      aria-label="导出研究"
                    >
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
                        {downloading && (
                          <LoaderCircle size={15} className="spin" />
                        )}
                        下载
                      </button>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              </div>
            </div>
            <ResearchStageBar
              task={research}
              bundle={bundle}
              conversation={conversation.data}
              openArtifact={openArtifact}
            />
            {failureDetail && (
              <TechnicalFailure
                detail={failureDetail}
                retry={
                  resumableStatuses.has(research.status) && !waitingForUser
                    ? () => action.mutate("resume")
                    : undefined
                }
                retrying={action.isPending}
              />
            )}
          </header>
        )}
        details={
          <>
            <h2>研究问题与范围</h2>
            <p>{research.question}</p>
            <dl className="research-metadata">
              <div>
                <dt>信息截止</dt>
                <dd>{formatDate(research.asOf, true)}</dd>
              </div>
              <div>
                <dt>当前阶段</dt>
                <dd>{phaseLabel(research.phase)}</dd>
              </div>
              <div>
                <dt>研究模型</dt>
                <dd>
                  {research.modelBinding
                    ? `${research.modelBinding.displayName} · ${modelSourceLabel(research.modelBinding.source)}`
                    : research.model
                      ? `${research.modelProvider ?? "服务端模型"} · ${research.model}`
                      : "Auto · 等待选择模型"}
                </dd>
              </div>
              <div>
                <dt>检索与研究策略</dt>
                <dd>{research.strategyVersion}</dd>
              </div>
            </dl>
          </>
        }
        artifact={
          target ? (
            <ResearchArtifacts
              key={`${id}:${target}`}
              target={target}
              bundle={bundle}
              conversation={conversation.data}
              open={openArtifact}
              close={closeArtifact}
              openEvidence={setEvidence}
              onSelection={(request) => {
                setSelection(request);
                if (document.querySelector(".artifact-overlay"))
                  closeArtifact();
              }}
            />
          ) : null
        }
      >
        <ResearchProcess
          key={id}
          task={research}
          evidence={bundle.evidence}
          openEvidence={setEvidence}
          stream={stream}
          conversation={conversation.data}
          pending={conversation.isPending}
          error={conversation.error}
          retry={() => void conversation.refetch()}
          openArtifact={openArtifact}
          selectionRequest={selection}
          clearSelection={clearSelection}
          startFollowUp={(question = "") => setFollowUp(question)}
          openEvent={openEvent}
        />
      </ResearchLayout>
      <EvidenceReader evidence={evidence} close={() => setEvidence(null)} />
      <Modal
        open={Boolean(eventId)}
        onOpenChange={(open) => {
          if (!open) closeEvent();
        }}
        title="执行事件详情"
        description="这里显示该工具或命令事件的完整结构化数据，字段已经过敏感信息脱敏。"
        wide
      >
        {eventQuery.isPending ? (
          <Loading label="正在读取事件…" />
        ) : eventQuery.isError ? (
          <ErrorNotice message={messageOf(eventQuery.error)} />
        ) : eventQuery.data ? (
          <pre className="event-json-viewer">
            {JSON.stringify(eventQuery.data, null, 2)}
          </pre>
        ) : null}
      </Modal>
      {followUp !== null && (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open) setFollowUp(null);
          }}
          title="创建关联研究"
          description="研究范围发生变化时，新建关联任务，并保留当前研究的共识和历史结论。"
        >
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              createRelated.mutate();
            }}
          >
            <label className="field">
              新的研究问题
              <textarea
                value={followUp}
                onChange={(event) => setFollowUp(event.target.value)}
                rows={5}
                required
                minLength={5}
                maxLength={12000}
              />
            </label>
            {createRelated.isError && (
              <ErrorNotice message={messageOf(createRelated.error)} />
            )}
            <button
              className="button button-primary"
              type="submit"
              disabled={createRelated.isPending}
            >
              {createRelated.isPending && (
                <LoaderCircle size={15} className="spin" />
              )}
              创建研究并讨论计划
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}
