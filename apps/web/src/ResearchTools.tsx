import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Save } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api } from "./api";
import { ErrorNotice, Loading } from "./components";
import { messageOf } from "./model";
import type {
  ResearchProvider,
  ResearchToolSettings,
  ResearchToolSettingsInput,
} from "./researchTypes";
import "./research.css";

const providers = [
  {
    id: "tavily",
    name: "Tavily",
    description: "网页搜索，发现中英文公开资料。",
    href: "https://app.tavily.com/",
  },
  {
    id: "exa",
    name: "Exa",
    description: "补充主题相近、特定类别与官方来源。",
    href: "https://dashboard.exa.ai/",
  },
  {
    id: "firecrawl",
    name: "Firecrawl",
    description: "静态读取未取得正文时，解析动态网页。",
    href: "https://www.firecrawl.dev/app",
  },
] as const;

function SettingsForm({ initial }: { initial: ResearchToolSettings }) {
  const client = useQueryClient();
  const [enabled, setEnabled] = useState(
    () =>
      Object.fromEntries(
        providers.map((p) => [p.id, initial.providers[p.id].enabled]),
      ) as Record<ResearchProvider, boolean>,
  );
  const [keys, setKeys] = useState<Record<ResearchProvider, string>>({
    tavily: "",
    exa: "",
    firecrawl: "",
  });
  const [cleared, setCleared] = useState<
    Partial<Record<ResearchProvider, boolean>>
  >({});
  const [secUserAgent, setSecUserAgent] = useState(initial.secUserAgent ?? "");
  const [doclingEnabled, setDoclingEnabled] = useState(initial.doclingEnabled);
  const [limits, setLimits] = useState(initial.limits);
  const [dirty, setDirty] = useState(false);
  const save = useMutation({
    mutationFn: (input: ResearchToolSettingsInput) =>
      api.saveToolSettings(input),
    onSuccess: (data) => {
      client.setQueryData(["research-tool-settings"], data);
      setKeys({ tavily: "", exa: "", firecrawl: "" });
      setCleared({});
      setDirty(false);
    },
  });
  const change = () => {
    setDirty(true);
    save.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Empty key inputs preserve the server secret; explicit removal is a separate action.
    const updates: NonNullable<ResearchToolSettingsInput["providers"]> = {};
    for (const provider of providers) {
      const key = keys[provider.id].trim();
      updates[provider.id] = {
        enabled: enabled[provider.id],
        ...(cleared[provider.id]
          ? { apiKey: null }
          : key
            ? { apiKey: key }
            : {}),
      };
    }
    save.mutate({
      providers: updates,
      secUserAgent: secUserAgent.trim() || null,
      doclingEnabled,
      limits,
    });
  };
  return (
    <form className="research-tools-form" onSubmit={submit}>
      <fieldset disabled={save.isPending}>
        <section
          className="research-setting-section"
          aria-labelledby="search-services-title"
        >
          <header>
            <h2 id="search-services-title">搜索与网页读取</h2>
            <p>密钥保存在当前账户的服务端。已配置的密钥留空即可保留。</p>
          </header>
          <div className="research-provider-list">
            {providers.map((provider) => {
              const saved = initial.providers[provider.id].keyConfigured;
              return (
                <div className="research-provider-row" key={provider.id}>
                  <div className="research-provider-info">
                    <h3>{provider.name}</h3>
                    <p>{provider.description}</p>
                    <a
                      className="text-link"
                      href={provider.href}
                      target="_blank"
                      rel="noreferrer"
                    >
                      获取 API Key <ExternalLink size={13} />
                    </a>
                  </div>
                  <div className="research-provider-fields">
                    <div className="research-provider-state">
                      <label className="research-toggle">
                        <input
                          type="checkbox"
                          checked={enabled[provider.id]}
                          onChange={(event) => {
                            setEnabled({
                              ...enabled,
                              [provider.id]: event.target.checked,
                            });
                            change();
                          }}
                        />
                        启用 {provider.name}
                      </label>
                      <span
                        className={
                          saved && !cleared[provider.id]
                            ? "research-status-good"
                            : "research-muted"
                        }
                      >
                        {cleared[provider.id]
                          ? "保存后移除"
                          : saved
                            ? "密钥已配置"
                            : "密钥未配置"}
                      </span>
                    </div>
                    <label className="field">
                      <span className="sr-only">{provider.name} API Key</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        spellCheck={false}
                        aria-label={`${provider.name} API Key`}
                        placeholder={
                          cleared[provider.id]
                            ? "已标记移除；可输入新密钥"
                            : saved
                              ? "输入新密钥以替换，留空保留"
                              : "填写 API Key"
                        }
                        value={keys[provider.id]}
                        onChange={(event) => {
                          setKeys({
                            ...keys,
                            [provider.id]: event.target.value,
                          });
                          setCleared({ ...cleared, [provider.id]: false });
                          change();
                        }}
                      />
                    </label>
                    {saved && (
                      <button
                        type="button"
                        className="text-button research-key-action"
                        onClick={() => {
                          setCleared({
                            ...cleared,
                            [provider.id]: !cleared[provider.id],
                          });
                          setKeys({ ...keys, [provider.id]: "" });
                          change();
                        }}
                      >
                        {cleared[provider.id]
                          ? `撤销移除 ${provider.name} 密钥`
                          : `移除 ${provider.name} 密钥`}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        <section
          className="research-setting-section"
          aria-labelledby="original-sources-title"
        >
          <header>
            <h2 id="original-sources-title">公告与文件解析</h2>
          </header>
          <div className="research-setting-columns">
            <div>
              <label className="field">
                SEC 请求标识
                <input
                  value={secUserAgent}
                  maxLength={250}
                  minLength={8}
                  placeholder="机构名称 contact@example.com"
                  onChange={(event) => {
                    setSecUserAgent(event.target.value);
                    change();
                  }}
                />
              </label>
              <p className="research-field-hint">
                读取 SEC 披露需要机构名称和联系邮箱，留空将停用此数据源。
              </p>
            </div>
            <div className="research-parser-option">
              <label className="research-toggle">
                <input
                  type="checkbox"
                  checked={doclingEnabled}
                  onChange={(event) => {
                    setDoclingEnabled(event.target.checked);
                    change();
                  }}
                />
                启用 Docling 文件解析
              </label>
              <p className="research-field-hint">
                用于复杂 PDF、表格与扫描件。需要本机研究服务已安装解析组件。
              </p>
            </div>
          </div>
        </section>
        <section
          className="research-setting-section"
          aria-labelledby="execution-limits-title"
        >
          <header>
            <h2 id="execution-limits-title">单次研究上限</h2>
            <p>主研究、调查、写作与核查共用任务额度。达到上限时保存进度。</p>
          </header>
          <div className="research-limits">
            <label className="field">
              Token 上限
              <input
                type="number"
                min={1000}
                max={10000000}
                step={1000}
                required
                value={
                  Number.isFinite(limits.maxTokens) ? limits.maxTokens : ""
                }
                onChange={(event) => {
                  setLimits({
                    ...limits,
                    maxTokens: event.target.valueAsNumber,
                  });
                  change();
                }}
              />
            </label>
            <label className="field">
              工具调用上限
              <input
                type="number"
                min={1}
                max={2000}
                required
                value={
                  Number.isFinite(limits.maxToolCalls)
                    ? limits.maxToolCalls
                    : ""
                }
                onChange={(event) => {
                  setLimits({
                    ...limits,
                    maxToolCalls: event.target.valueAsNumber,
                  });
                  change();
                }}
              />
            </label>
            <label className="field">
              执行时长（分钟）
              <input
                type="number"
                min={1}
                max={1440}
                required
                value={
                  Number.isFinite(limits.maxDurationMs)
                    ? limits.maxDurationMs / 60000
                    : ""
                }
                onChange={(event) => {
                  setLimits({
                    ...limits,
                    maxDurationMs: event.target.valueAsNumber * 60000,
                  });
                  change();
                }}
              />
            </label>
            <label className="field">
              同时调查数量
              <select
                value={limits.subagentConcurrency}
                onChange={(event) => {
                  setLimits({
                    ...limits,
                    subagentConcurrency: Number(event.target.value),
                  });
                  change();
                }}
              >
                <option value={1}>1 项</option>
                <option value={2}>2 项</option>
                <option value={3}>3 项</option>
              </select>
            </label>
          </div>
        </section>
      </fieldset>
      {save.isError && <ErrorNotice message={messageOf(save.error)} />}
      <footer className="research-tools-actions">
        <span role="status" aria-live="polite">
          {save.isSuccess && !dirty ? (
            <>
              <Check size={16} />
              设置已保存
            </>
          ) : dirty ? (
            "有未保存的修改"
          ) : (
            "修改配置后保存"
          )}
        </span>
        <button
          type="submit"
          className="button button-primary"
          disabled={!dirty || save.isPending}
        >
          <Save size={16} />
          {save.isPending ? "正在保存…" : "保存设置"}
        </button>
      </footer>
    </form>
  );
}

export function ResearchTools() {
  const settings = useQuery({
    queryKey: ["research-tool-settings"],
    queryFn: api.toolSettings,
    refetchOnWindowFocus: false,
  });
  return (
    <div className="page research-tools-page">
      <header className="page-heading">
        <div>
          <span className="eyebrow">研究设置</span>
          <h1>研究工具</h1>
          <p>配置资料搜索、原文读取和执行额度。</p>
        </div>
      </header>
      {settings.isPending ? (
        <Loading label="正在读取研究工具…" />
      ) : settings.isError ? (
        <ErrorNotice
          message={messageOf(settings.error)}
          retry={() => void settings.refetch()}
        />
      ) : (
        <SettingsForm initial={settings.data} />
      )}
    </div>
  );
}
