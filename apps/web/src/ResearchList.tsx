// 页面结构与样式直接迁移自 986f902 的 ResearchList；搜索、筛选和统计交给当前账户接口。
import { useDeferredValue, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, FileSearch, Plus, Search } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import type { SessionStatusFilter } from '@consensus/web-client';
import { client } from './api';
import { ErrorNotice, Loading } from './components';
import { messageOf, statusLabels } from './model';
function formatDate(value?: string, time = false) { return value ? new Date(value).toLocaleString(undefined, time ? undefined : { year: 'numeric', month: '2-digit', day: '2-digit' }) : '未限定'; }
function StatusTag({status}: {status: string}) { return <span className={`status-tag status-${status}`}><span className="status-dot" />{statusLabels[status] ?? status}</span>; }
function Empty({title, children}: {title: string; children?: ReactNode}) { return <div className="empty-state"><FileSearch size={30} strokeWidth={1.3} /><h2>{title}</h2>{children && <p>{children}</p>}</div>; }
export function ResearchList({ archived = false }: { archived?: boolean }) {
  const navigate = useNavigate();
  const [search, setSearch] = useState(''), [filter, setFilter] = useState<SessionStatusFilter>('all'), [offset, setOffset] = useState(0);
  const query = useDeferredValue(search);
  const tasks = useQuery({
    queryKey: ['sessions', archived, offset, query, filter],
    queryFn: ({ signal }) => client.sessions(archived, offset, signal, { query, status: filter }),
    refetchInterval: 10_000,
  });
  const filtered = tasks.data?.items ?? [];
  const activeCount = tasks.data?.activeCount ?? 0;
  return (
    <div className="page research-list-page">
      <header className="page-heading">
        <div>
          <span className="eyebrow">工作区</span>
          <h1>{archived ? "已归档研究" : "研究任务"}</h1>
          <p>从公开信息整理共识，持续检查判断依据。</p>
        </div>
        <button
          className="button button-primary"
          type="button"
          onClick={() => navigate("/new")}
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
            onChange={(event) => { setSearch(event.target.value); setOffset(0); }}
            placeholder="搜索研究任务"
          />
        </label>
        <label className="filter-select">
          <span className="sr-only">任务状态筛选</span>
          <select
            value={filter}
            onChange={(event) => { setFilter(event.target.value as SessionStatusFilter); setOffset(0); }}
          >
            <option value="all">全部状态</option>
            <option value="active">进行中与等待中</option>
            <option value="finished">已完成</option>
            <option value="stopped">已停止</option>
          </select>
        </label>
        <span className="list-count">
          {tasks.data
            ? `${tasks.data.total} 项研究${activeCount ? ` · ${activeCount} 项进行中与等待中` : ""}`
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
          title={tasks.data.total ? "没有匹配的研究" : "创建第一项研究"}
        >
          {tasks.data.total
            ? "调整关键词或状态筛选。"
            : "提出一个明确问题，开始收集证据与检查判断依据。"}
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
              key={task.sessionId}
              to={`/research/${task.sessionId}`}
            >
              <div className="research-row-main">
                <h2>{task.title}</h2>
                <p>{task.question}</p>
                <span className="row-meta">
                  信息截止 {formatDate(task.informationCutoff)}
                </span>
              </div>
              <StatusTag status={task.status ?? "pending"} />
              <time dateTime={task.updatedAt}>
                {formatDate(task.updatedAt, true)}
              </time>
              <ArrowUpRight className="row-arrow" size={17} />
            </Link>
          ))}
        </div>
      )}
      {tasks.data && <div className="pi-actions"><span className="list-count">匹配 {tasks.data.matchedTotal} 项研究</span><button className="button button-quiet" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button><button className="button button-quiet" disabled={tasks.data.nextOffset === null} onClick={() => setOffset(tasks.data!.nextOffset!)}>下一页</button></div>}
    </div>
  );
}
