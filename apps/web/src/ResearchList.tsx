import type { TaskStatus } from "@consensus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, LoaderCircle, Plus, Search } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "./api";
import { Empty, ErrorNotice, Loading, Modal, StatusTag } from "./components";
import { ModelPicker } from "./ModelPicker";
import {
  busyStatuses,
  formatDate,
  localDateTime,
  messageOf,
  researchInput,
} from "./model";
import { autoModel, type ModelSelection } from "./modelTypes";

export function NewResearch({ close }: { close: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [question, setQuestion] = useState("");
  const [title, setTitle] = useState("");
  const [asOf, setAsOf] = useState(localDateTime);
  const [language, setLanguage] = useState<"zh" | "en">("zh");
  const [model, setModel] = useState<ModelSelection>(autoModel);
  const [error, setError] = useState("");
  const create = useMutation({
    mutationFn: () =>
      api.create(researchInput({ question, title, asOf, language, model })),
    onSuccess: ({ task }) => {
      void client.invalidateQueries({ queryKey: ["tasks"] });
      close();
      navigate(`/research/${task.id}`);
    },
    onError: (reason) => setError(messageOf(reason)),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    create.mutate();
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) close();
      }}
      title="新建研究"
      description="提出研究问题，助手会先与你明确需求，再提供可编辑的研究计划。"
      wide
    >
      <form onSubmit={submit} className="form-stack">
        <label className="field">
          研究问题 <span className="required-label">必填</span>
          <textarea
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            rows={6}
            minLength={5}
            maxLength={12000}
            required
            placeholder="希望研究哪些行业、企业或事件？哪些市场判断需要进一步验证？"
          />
        </label>
        <label className="field">
          研究名称 <span className="muted optional-label">选填</span>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={180}
            placeholder="留空时根据问题生成"
          />
        </label>
        <div className="form-columns">
          <label className="field">
            信息截止时间
            <input
              type="datetime-local"
              value={asOf}
              onChange={(event) => setAsOf(event.target.value)}
            />
          </label>
          <label className="field">
            报告语言
            <select
              value={language}
              onChange={(event) =>
                setLanguage(event.target.value as "zh" | "en")
              }
            >
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </label>
        </div>
        <p className="field-hint">
          截止时间用于界定研究可使用的信息，按本机时区填写。
        </p>
        <div className="model-selection-field">
          <span className="field-label">研究模型</span>
          <ModelPicker value={model} onChange={setModel} label="研究模型" />
          <p className="field-hint">
            研究开始后会记录实际使用的 provider 和模型。
          </p>
        </div>
        {error && <ErrorNotice message={error} />}
        <footer className="form-actions">
          <button
            type="button"
            className="button button-quiet"
            onClick={close}
            disabled={create.isPending}
          >
            取消
          </button>
          <button
            type="submit"
            className="button button-primary"
            disabled={create.isPending}
          >
            {create.isPending ? (
              <LoaderCircle size={16} className="spin" />
            ) : (
              <Plus size={16} />
            )}
            {create.isPending ? "正在创建…" : "开始研究"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function ResearchList() {
  const tasks = useQuery({
    queryKey: ["tasks"],
    queryFn: api.tasks,
    refetchInterval: 10_000,
  });
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const filtered = useMemo(
    () =>
      (tasks.data?.tasks ?? [])
        .filter((task) => {
          const matches = `${task.title} ${task.question}`
            .toLocaleLowerCase()
            .includes(search.toLocaleLowerCase());
          return (
            matches &&
            (filter === "all" ||
              (filter === "active"
                ? busyStatuses.has(task.status) ||
                  task.status.startsWith("waiting")
                : filter === "finished"
                  ? task.status.startsWith("completed")
                  : ["failed", "cancelled", "interrupted"].includes(
                      task.status,
                    )))
          );
        })
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [tasks.data, search, filter],
  );
  const activeCount =
    tasks.data?.tasks.filter((task) => busyStatuses.has(task.status)).length ??
    0;
  return (
    <div className="page research-list-page">
      <header className="page-heading">
        <div>
          <span className="eyebrow">工作区</span>
          <h1>研究任务</h1>
          <p>从公开信息整理共识，持续检查判断依据。</p>
        </div>
        <button
          className="button button-primary"
          type="button"
          onClick={() => setCreating(true)}
        >
          <Plus size={17} />
          新建研究
        </button>
      </header>
      <div className="list-toolbar">
        <label className="search-field">
          <Search size={16} />
          <span className="sr-only">搜索研究任务</span>
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索研究任务"
          />
        </label>
        <label className="filter-select">
          <span className="sr-only">任务状态筛选</span>
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <option value="all">全部状态</option>
            <option value="active">进行中与等待中</option>
            <option value="finished">已完成</option>
            <option value="stopped">已停止</option>
          </select>
        </label>
        <span className="list-count">
          {tasks.data
            ? `${tasks.data.tasks.length} 项研究${activeCount ? ` · ${activeCount} 项进行中` : ""}`
            : ""}
        </span>
      </div>
      {tasks.isPending ? (
        <Loading />
      ) : tasks.isError ? (
        <ErrorNotice
          message={messageOf(tasks.error)}
          retry={() => void tasks.refetch()}
        />
      ) : filtered.length === 0 ? (
        <Empty
          title={tasks.data.tasks.length ? "没有匹配的研究" : "创建第一项研究"}
        >
          {tasks.data.tasks.length
            ? "调整关键词或状态筛选。"
            : "提出一个明确问题，开始收集证据与检查市场观点。"}
        </Empty>
      ) : (
        <div className="research-table">
          <div className="research-table-heading">
            <span>研究问题</span>
            <span>状态</span>
            <span>更新于</span>
            <span />
          </div>
          {filtered.map((task) => (
            <Link
              className="research-row"
              key={task.id}
              to={`/research/${task.id}`}
            >
              <div className="research-row-main">
                <h2>{task.title}</h2>
                <p>{task.question}</p>
                <span className="row-meta">
                  信息截止 {formatDate(task.asOf)}
                </span>
              </div>
              <StatusTag status={task.status as TaskStatus} />
              <time dateTime={task.updatedAt}>
                {formatDate(task.updatedAt, true)}
              </time>
              <ArrowUpRight className="row-arrow" size={17} />
            </Link>
          ))}
        </div>
      )}
      {creating && <NewResearch close={() => setCreating(false)} />}
    </div>
  );
}
