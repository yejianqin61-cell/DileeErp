"use client";

import { useTranslate } from "../../features/agent-chat/i18n";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import type { ToolStepView } from "../../lib/business-query-state";
import { AGENT_TOOL_LABELS, normalizeToolStatus, toolErrorReason, toolOperationLabel, toolStepStatusLabel, toolStepSummary, type AgentToolStepStatus } from "../../lib/agent-tool-labels";

const TICKET_INTAKE_TOOL = "ticket_intake";

function intakeStepSummary(operation: string, status: AgentToolStepStatus, t: ReturnType<typeof useTranslate>): string {
  if (status === "running") return t("toolIntakeRunning");
  if (status === "error") return t("toolIntakeFailed");
  if (status === "success") return operation === "ask" ? t("toolIntakeAskDone") : t("toolIntakeDraftDone");
  return t("toolIntakePending");
}

function localizedStatusLabel(status: string, t: ReturnType<typeof useTranslate>): string {
  const normalized = normalizeToolStatus(status);
  if (normalized === "running") return t("toolStatusRunning");
  if (normalized === "success") return t("toolStatusCompleted");
  if (normalized === "error") return t("toolStatusFailed");
  return t("toolStatusPending");
}

function localizedDomain(tool: string, t: ReturnType<typeof useTranslate>): string {
  if (tool === TICKET_INTAKE_TOOL) return t("toolIntakeDomain");
  return AGENT_TOOL_LABELS[tool] ?? "业务数据";
}

function localizedOperation(tool: string, operation: string, t: ReturnType<typeof useTranslate>): string {
  if (tool === TICKET_INTAKE_TOOL) {
    if (operation === "ask") return t("toolIntakeOpAsk");
    if (operation === "draft") return t("toolIntakeOpDraft");
    return t("toolIntakeDomain");
  }
  return toolOperationLabel(tool, operation);
}

function intakeOnlyPresentation(steps: ToolStepView[], t: ReturnType<typeof useTranslate>): { status: AgentToolStepStatus; label: string } {
  const runningStep = [...steps].reverse().find((step) => normalizeToolStatus(step.status) === "running");
  if (runningStep) return { status: "running", label: t("toolIntakeRunning") };
  const lastStep = steps[steps.length - 1];
  const lastStatus = normalizeToolStatus(lastStep.status);
  if (lastStatus === "error") return { status: "error", label: t("toolIntakeFailed") };
  const draftDone = steps.some((step) => step.operation === "draft" && normalizeToolStatus(step.status) === "success");
  if (draftDone) return { status: "success", label: t("toolIntakeDraftDone") };
  const askDone = steps.some((step) => step.operation === "ask" && normalizeToolStatus(step.status) === "success");
  if (askDone) return { status: "success", label: t("toolIntakeAskDone") };
  return { status: lastStatus, label: intakeStepSummary(lastStep.operation, lastStatus, t) };
}

export function AgentToolSteps({ steps }: { steps: ToolStepView[] }) {
  const t = useTranslate();
  if (steps.length === 0) return null;
  const hasIntake = steps.some((step) => step.tool === TICKET_INTAKE_TOOL);
  if (hasIntake) {
    return <div className="agent-tools" data-testid="agent-tool-steps" aria-label={t("toolSteps")}>
      <AgentGroupedToolSteps steps={steps} />
    </div>;
  }
  return <div className="agent-tools" data-testid="agent-tool-steps" aria-label={t("toolSteps")}>
    {steps.map((step, index) => <AgentToolStep key={`${step.tool}:${step.operation}:${index}`} step={step} />)}
  </div>;
}

function AgentGroupedToolSteps({ steps }: { steps: ToolStepView[] }) {
  const t = useTranslate();
  const [expanded, setExpanded] = useState(false);
  const onlyIntake = steps.every((step) => step.tool === TICKET_INTAKE_TOOL);
  let status: AgentToolStepStatus;
  let label: string;
  if (onlyIntake) {
    const view = intakeOnlyPresentation(steps, t);
    status = view.status;
    label = view.label;
  } else {
    const hasRunning = steps.some((step) => normalizeToolStatus(step.status) === "running");
    const querySteps = steps.filter((step) => step.tool !== TICKET_INTAKE_TOOL);
    const hasQuerySuccess = querySteps.some((step) => normalizeToolStatus(step.status) === "success");
    const hasQueryError = querySteps.some((step) => normalizeToolStatus(step.status) === "error");
    const intakeSteps = steps.filter((step) => step.tool === TICKET_INTAKE_TOOL);
    const lastIntake = intakeSteps[intakeSteps.length - 1];
    const lastIntakeStatus = lastIntake ? normalizeToolStatus(lastIntake.status) : "pending";
    const isAsk = lastIntake?.operation === "ask";
    if (hasRunning) {
      status = "running";
      label = t("toolMixedRunning");
    } else if (lastIntakeStatus === "error") {
      status = "error";
      label = hasQuerySuccess ? t("toolMixedIntakeFailed") : t("toolMixedBothFailed");
    } else if (lastIntakeStatus !== "success") {
      status = "pending";
      label = t("toolIntakePending");
    } else if (hasQuerySuccess && !hasQueryError) {
      status = "success";
      label = t("toolMixedSummary");
    } else if (hasQuerySuccess) {
      status = "success";
      label = isAsk ? t("toolMixedPartialQueryAskDone") : t("toolMixedPartialQueryDraftDone");
    } else {
      status = "error";
      label = isAsk ? t("toolMixedQueryFailedAskDone") : t("toolMixedQueryFailedDraftDone");
    }
  }
  return <div className="agent-tool" data-testid="agent-tool-step" data-status={status}>
    <button type="button" className="agent-tool-head" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)} data-testid="agent-tool-step-toggle">
      <span className="agent-tool-dot" data-status={status} aria-hidden="true" />
      <span className="agent-tool-label">{label}</span>
      <ChevronDown size={13} className="agent-tool-chevron" aria-hidden="true" />
    </button>
    {expanded && <div className="agent-tool-body" data-testid="agent-tool-step-detail">
      {steps.map((step, index) => {
        const stepStatus = normalizeToolStatus(step.status);
        return <div key={`${step.tool}:${step.operation}:${index}`}>
          <p>{t("toolDomain")}<strong>{localizedDomain(step.tool, t)}</strong></p>
          <p>{t("toolOperation")}<strong>{localizedOperation(step.tool, step.operation, t)}</strong></p>
          <p>{t("toolStatus")}<strong>{localizedStatusLabel(step.status, t)}</strong></p>
          {stepStatus === "error" && <p>{t("toolReason")}<strong>{toolErrorReason(step.code)}</strong></p>}
        </div>;
      })}
      <p className="agent-tool-safe">{t("toolSafe")}</p>
    </div>}
  </div>;
}

function AgentToolStep({ step }: { step: ToolStepView }) {
  const t = useTranslate();
  const [expanded, setExpanded] = useState(false);
  const status = normalizeToolStatus(step.status);
  const domain = AGENT_TOOL_LABELS[step.tool] ?? "业务数据";
  const operation = toolOperationLabel(step.tool, step.operation);
  return <div className="agent-tool" data-testid="agent-tool-step" data-status={status}>
    <button type="button" className="agent-tool-head" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)} data-testid="agent-tool-step-toggle">
      <span className="agent-tool-dot" data-status={status} aria-hidden="true" />
      <span className="agent-tool-label">{toolStepSummary(step.tool, step.operation, step.status)}</span>
      <ChevronDown size={13} className="agent-tool-chevron" aria-hidden="true" />
    </button>
    {expanded && <div className="agent-tool-body" data-testid="agent-tool-step-detail">
      <p>{t("toolDomain")}<strong>{domain}</strong></p>
      <p>{t("toolOperation")}<strong>{operation}</strong></p>
      <p>{t("toolStatus")}<strong>{toolStepStatusLabel(step.status)}</strong></p>
      {status === "error" && <p>{t("toolReason")}<strong>{toolErrorReason(step.code)}</strong></p>}
      <p className="agent-tool-safe">{t("toolSafe")}</p>
    </div>}
  </div>;
}
