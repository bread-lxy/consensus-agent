import { createContext, useContext, type ReactNode } from "react";
import { Markdown as PiMarkdown } from "./components";
import type { ResultFigure } from "@consensus/web-client";
import type { Evidence } from "./result-model";
export const ResultSession = createContext<{ sessionId: string; openMaterial?: (id: string, line?: number) => void }>({ sessionId: "" });
export function Empty({ title, children }: { title: string; children?: ReactNode }) { return <section className="empty-state"><h3>{title}</h3><p>{children}</p></section>; }
export function Markdown({ text, evidence, onEvidence, figures }: { text: string; evidence: Evidence[]; figures?: ResultFigure[]; onEvidence?: (item: Evidence) => void }) {
  const context = useContext(ResultSession);
  return <PiMarkdown text={text} sessionId={context.sessionId} figures={figures ?? []} openMaterial={(id, line) => { if (context.openMaterial) return context.openMaterial(id, line); const item = evidence.find(value => value.id === id); if (item) onEvidence?.(item); }} />;
}
export function EvidenceRefs({ ids, evidence, open, label }: { ids: string[]; evidence: Evidence[]; open: (item: Evidence) => void; label?: string }) {
  const context = useContext(ResultSession);
  if (!ids.length) return null;
  return <div className="evidence-refs">{label && <span>{label}</span>}{[...new Set(ids)].map(id => { const item = evidence.find(value => value.id === id); return item ? <button type="button" key={id} className="evidence-ref" onClick={() => open(item)} title={item.title}>证据 {evidence.indexOf(item) + 1}</button> : context.openMaterial ? <button type="button" key={id} className="evidence-ref" onClick={() => context.openMaterial?.(id)}>材料 {id}</button> : <span className="evidence-ref evidence-ref-missing" key={id}>证据未提供</span>; })}</div>;
}
