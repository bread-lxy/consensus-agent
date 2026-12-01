import type { EvidenceLocation } from "@consensus/contracts";

export type ResearchProvider = "tavily" | "exa" | "firecrawl";
export interface ResearchLimits {
  maxTokens: number;
  maxToolCalls: number;
  maxDurationMs: number;
  subagentConcurrency: number;
}
export interface ResearchToolSettings {
  providers: Record<
    ResearchProvider,
    { enabled: boolean; keyConfigured: boolean }
  >;
  secUserAgent: string | null;
  doclingEnabled: boolean;
  limits: ResearchLimits;
}
export interface ResearchToolSettingsInput {
  providers?: Partial<
    Record<ResearchProvider, { enabled?: boolean; apiKey?: string | null }>
  >;
  secUserAgent?: string | null;
  doclingEnabled?: boolean;
  limits?: Partial<ResearchLimits>;
}
interface ResearchRecord {
  id: string;
  createdAt: string;
}
export interface SamplingPlan extends ResearchRecord {
  version: number;
  objective: string;
  propositions: string[];
  actorTypes: string[];
  regions: string[];
  period: string;
  sourceTypes: string[];
  inclusionRules: string[];
  exclusionRules: string[];
  changeReason?: string;
}
export interface SearchRecord extends ResearchRecord {
  sequence: number;
  provider: string;
  query: string;
  purpose: "sampling" | "directed" | "counter_evidence";
  status: "succeeded" | "failed";
  error?: string;
  propositionId?: string;
  results: { url: string; title: string; publishedAt?: string | null }[];
}
export interface ClaimAudit extends ResearchRecord {
  statement: string;
  verdict: "supported" | "insufficient" | "contradicted" | "uncertain";
  reason: string;
  evidenceLocations: EvidenceLocation[];
  revision: number;
  assessmentId: string;
}
export interface Calculation extends ResearchRecord {
  operation: "sum" | "mean" | "ratio" | "growth" | "cagr" | "dcf";
  values: (number | string)[];
  periods?: number;
  rate?: number;
  unit: string;
  result: string;
  evidenceIds: string[];
}
export interface Investigation {
  id: string;
  role: "investigator" | "writer";
  status: string;
  question?: string;
  scope?: string;
  updatedAt: string;
  error?: string;
  findings?:
    | string
    | {
        summary: string;
        findings: {
          statement: string;
          evidenceIds: string[];
          passage: string;
        }[];
        searchIds: string[];
        gaps: string[];
      };
}
export interface ResearchState {
  version: number;
  samplingPlans: SamplingPlan[];
  propositions: (ResearchRecord & {
    label: string;
    scope: {
      entity: string;
      metric: string;
      geography: string;
      period: string;
      direction: string;
    };
  })[];
  searches: SearchRecord[];
  sourceLinks: (ResearchRecord & {
    evidenceId: string;
    originalEvidenceId: string;
    relationship: "reprint" | "quotes";
    proofQuote: string;
    basis: string;
  })[];
  work: null | {
    version: number;
    summary: string;
    unresolved: string[];
    contradictions: string[];
    rejectedHypotheses: string[];
    nextActions: string[];
    coverage: {
      dimension: "actor" | "region" | "period" | "source_type" | "proposition";
      item: string;
      status: "covered" | "partial" | "missing";
      evidenceIds: string[];
      searchIds: string[];
      note: string;
    }[];
  };
  outline: null | {
    title: string;
    version: number;
    sections: {
      heading: string;
      question: string;
      keyClaims: { id: string; statement: string; evidenceIds: string[] }[];
      calculationIds: string[];
      gaps: string[];
    }[];
  };
  investigations: Investigation[];
  audits: ClaimAudit[];
  calculations: Calculation[];
  usage: null | {
    elapsedMs?: number;
    toolCalls: number;
    tokens: Record<string, number>;
    costUsd?: number;
    modelUsage?: Record<
      string,
      {
        inputTokens?: number;
        outputTokens?: number;
        modelRequests?: number;
        modelSteps?: number;
        costUsd?: number;
        costReportedSteps?: number;
      }
    >;
  };
}

export interface ResearchFigure {
  id: string;
  taskId: string;
  title: string;
  type: "bar" | "line";
  unit: string;
  period: string;
  width: number;
  height: number;
  createdAt: string;
  reference: string;
  points: {
    label: string;
    calculationId: string;
    value: string;
    evidenceIds: string[];
  }[];
  sources: {
    id: string;
    title: string;
    publisher: string;
    url: string;
    publishedAt: string | null;
  }[];
}
