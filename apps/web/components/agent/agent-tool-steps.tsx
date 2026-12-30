"use client";

import { useTranslate } from "../../features/agent-chat/i18n";
import { useContext, useState } from "react";
import { ChevronRight } from "lucide-react";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import type { ToolStepView } from "../../lib/business-query-state";
import {
  normalizeToolStatus,
  toolErrorReason,
  toolOperationLabel,
  toolStepSummary,
  type AgentToolLocale,
  type AgentToolStepStatus,
} from "../../lib/agent-tool-labels";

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

function localizedOperation(tool: string, operation: string, locale: AgentToolLocale, t: ReturnType<typeof useTranslate>): string {
  if (tool === TICKET_INTAKE_TOOL) {
    if (operation === "ask") return t("toolIntakeOpAsk");
    if (operation === "draft") return t("toolIntakeOpDraft");
    return t("toolIntakeDomain");
  }
  return toolOperationLabel(tool, operation, locale);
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

function ToolStepDetails({ steps }: { steps: ToolStepView[] }) {
  const t = useTranslate();
  const { settings } = useContext(AgentSettingsContext);
  const locale = settings.locale;
  return (
    <div className="agent-tool-body" data-testid="agent-tool-step-detail">
      {steps.map((step, index) => {
        const stepStatus = normalizeToolStatus(step.status);
        return (
          <div className="agent-tool-row" key={`${step.tool}:${step.operation}:${index}`}>
            <span className="agent-tool-row-name">{localizedOperation(step.tool, step.operation, locale, t)}</span>
            <span className="agent-tool-row-status">{localizedStatusLabel(step.status, t)}</span>
            {stepStatus === "error" && (
              <span className="agent-tool-row-reason">{toolErrorReason(step.code, locale)}</span>
            )}
          </div>
        );
      })}
      <p className="agent-tool-safe">{t("toolSafe")}</p>
    </div>
  );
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
  if (steps.length > 1) {
    return <div className="agent-tools" data-testid="agent-tool-steps" aria-label={t("toolSteps")}>
      <AgentMergedQuerySteps steps={steps} />
    </div>;
  }
  return <div className="agent-tools" data-testid="agent-tool-steps" aria-label={t("toolSteps")}>
    {steps.map((step, index) => <AgentToolStep key={`${step.tool}:${step.operation}:${index}`} step={step} />)}
  </div>;
}

function AgentMergedQuerySteps({ steps }: { steps: ToolStepView[] }) {
  const t = useTranslate();
  const { settings } = useContext(AgentSettingsContext);
  const [expanded, setExpanded] = useState(false);
  const locale = settings.locale;
  const sep = locale === "en-US" ? ", " : "、";

  const statusByLabel = new Map<string, AgentToolStepStatus[]>();
  const orderedLabels: string[] = [];
  for (const step of steps) {
    const label = toolOperationLabel(step.tool, step.operation, locale);
    const list = statusByLabel.get(label);
    const st = normalizeToolStatus(step.status);
    if (list) {
      list.push(st);
    } else {
      orderedLabels.push(label);
      statusByLabel.set(label, [st]);
    }
  }

  const effectiveStatus = new Map<string, AgentToolStepStatus>();
  const runningLabels: string[] = [];
  const pendingLabels: string[] = [];
  const succeededLabels: string[] = [];
  const failedLabels: string[] = [];
  for (const label of orderedLabels) {
    const statuses = statusByLabel.get(label) ?? [];
    if (statuses.includes("running")) {
      effectiveStatus.set(label, "running");
      runningLabels.push(label);
    } else if (statuses.includes("error")) {
      effectiveStatus.set(label, "error");
      failedLabels.push(label);
    } else if (statuses.includes("pending")) {
      effectiveStatus.set(label, "pending");
      pendingLabels.push(label);
    } else {
      effectiveStatus.set(label, "success");
      succeededLabels.push(label);
    }
  }

  const unfinishedLabels = orderedLabels.filter((label) => {
    const st = effectiveStatus.get(label);
    return st === "running" || st === "pending";
  });
  const hasStarted = runningLabels.length > 0 || succeededLabels.length > 0 || failedLabels.length > 0;

  let status: AgentToolStepStatus;
  let summary: string;
  if (runningLabels.length > 0 || (pendingLabels.length > 0 && hasStarted)) {
    status = "running";
    summary = t("toolQueryMergedRunning", { names: unfinishedLabels.join(sep) });
  } else if (pendingLabels.length > 0) {
    status = "pending";
    summary = t("toolQueryMergedPending", { names: orderedLabels.join(sep) });
  } else if (failedLabels.length === 0 && succeededLabels.length === orderedLabels.length) {
    status = "success";
    summary = t("toolQueryMergedSuccess", { names: succeededLabels.join(sep) });
  } else if (succeededLabels.length > 0 && failedLabels.length > 0) {
    status = "error";
    summary = t("toolQueryMergedPartial", { succeeded: succeededLabels.join(sep), failed: failedLabels.join(sep) });
  } else {
    status = "error";
    summary = t("toolQueryMergedAllFailed", { names: failedLabels.join(sep) });
  }

  return <div className="agent-tool" data-testid="agent-tool-step" data-status={status}>
    <button type="button" className="agent-tool-head" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)} data-testid="agent-tool-step-toggle">
      <span className="agent-tool-label">{summary}</span>
      <ChevronRight size={14} strokeWidth={1.6} className="agent-tool-chevron" aria-hidden="true" />
    </button>
    {expanded && <ToolStepDetails steps={steps} />}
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
      <span className="agent-tool-label">{label}</span>
      <ChevronRight size={14} strokeWidth={1.6} className="agent-tool-chevron" aria-hidden="true" />
    </button>
    {expanded && <ToolStepDetails steps={steps} />}
  </div>;
}

function AgentToolStep({ step }: { step: ToolStepView }) {
  const t = useTranslate();
  const { settings } = useContext(AgentSettingsContext);
  const [expanded, setExpanded] = useState(false);
  const status = normalizeToolStatus(step.status);
  return <div className="agent-tool" data-testid="agent-tool-step" data-status={status}>
    <button type="button" className="agent-tool-head" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)} data-testid="agent-tool-step-toggle">
      <span className="agent-tool-label">{toolStepSummary(step.tool, step.operation, step.status, settings.locale)}</span>
      <ChevronRight size={14} strokeWidth={1.6} className="agent-tool-chevron" aria-hidden="true" />
    </button>
    {expanded && <ToolStepDetails steps={[step]} />}
  </div>;
}
