import { useState } from "react";
import type { ResearchDocument } from "@consensus/web-client";
import { QuestionsPanel } from "./QuestionsPanel";
import { PlanEditor } from "./CollaborationControls";
export function ResearchInteraction({ document, sessionId, submit, quote }: { document: ResearchDocument; sessionId: string; submit: (text: string, requestId: string) => Promise<void>; quote: (text: string) => void }) {
  const [closed, setClosed] = useState(false);
  const result = document.result;
  if (!result || !["questions", "plan"].includes(result.kind)) return null;
  if (closed) return <button className="text-button" onClick={() => setClosed(false)}>重新查看{result.kind === "questions" ? "研究问题" : "研究计划"}</button>;
  if (result.kind === "questions" && result.questions) return <QuestionsPanel question={{ ...result.questions, id: document.id, taskId: sessionId, answers: {} }} close={() => setClosed(true)} submit={submit} />;
  if (result.kind === "plan" && result.plan) return <PlanEditor plan={{ ...result.plan, id: document.id, taskId: sessionId, version: document.version ?? 1 }} submit={async (...args) => { await submit(...args); setClosed(true); }} requestRevision={() => quote(`请修改研究计划「${result.plan!.title}」（${document.id}）。我的要求：`)} />;
  return null;
}
