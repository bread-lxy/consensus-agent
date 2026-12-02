/** Stage-specific MCP capabilities shared by API and Codex runtimes. */
export const RESEARCH_TOOLS = new Set([
  "web_search",
  "company_filings",
  "company_facts",
  "sampling_plan_save",
  "native_search_record",
  "proposition_save",
  "source_link",
  "research_work_update",
  "report_outline_save",
  "source_fetch",
  "source_date",
  "evidence_list",
  "claim_add",
  "criteria_freeze",
  "consensus_freeze",
  "hypothesis_add",
  "hypothesis_resolve",
  "report_save",
  "research_assess",
  "research_state",
  "research_searches",
  "calculate",
  "chart_save",
  "ask_user",
  "present_plan",
  "progress",
  "deliver",
]);
export const PLANNING_TOOLS = new Set([
  "research_state",
  "research_searches",
  "ask_user",
  "present_plan",
  "progress",
]);
export const REVIEW_TOOLS = new Set(["evidence_list"]);
export const INVESTIGATION_TOOLS = new Set([
  "research_state",
  "research_searches",
  "evidence_list",
  "web_search",
  "source_fetch",
  "source_date",
  "company_filings",
  "company_facts",
  "calculate",
]);
export const WRITER_TOOLS = new Set([
  "research_state",
  "research_searches",
  "evidence_list",
]);
