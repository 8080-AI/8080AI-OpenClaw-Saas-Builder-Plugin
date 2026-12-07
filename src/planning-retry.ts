import { setTimeout as delay } from "node:timers/promises";
import { ApiError, getDesignPageRecords, type createApiClient, type PlanningStatus } from "./api-client.ts";
import { extractPendingSuggestion, type PendingSuggestion } from "./suggested-agents.ts";

export const PLANNING_RETRY = "retry_planning";
const FIRST_PAGE_RETRY = { phase: "first_page", label: "Retry First Page" } as const;
const FAILED_PAGES_RETRY = { phase: "auto", label: "Retry Failed Pages" } as const;

function designRetryAction(data: unknown) {
  const pages = getDesignPageRecords(data);
  const index = pages.findIndex((page) =>
    (page.generation_status === "failed" || (page.generation_status == null && page.generation_failed === true)) &&
    page.generation_phase !== "cancelled" && page.generation_stop_reason !== "cancelling" &&
    page.generation_in_progress !== true && page.credit_blocked !== true && page.can_retry !== false
  );
  if (index === -1) return undefined;
  return index === 0 ? FIRST_PAGE_RETRY : FAILED_PAGES_RETRY;
}

const retriesInFlight = new Set<string>();

function isPlanningActive(status: PlanningStatus): boolean {
  return status.is_active || [status.run_status, status.pipeline_run_status].some(
    (value) => value === "queued" || value === "running" || value === "queued_for_resume",
  );
}

function wasPlanningStopped(status: PlanningStatus): boolean {
  if (status.pipeline_run_status === "completed" || status.run_status === "completed") return false;
  return Boolean(status.cancelled_phase) || status.pipeline_run_status === "cancelled";
}

export function planningRecoverySuggestion(
  status: PlanningStatus | undefined,
  pending: PendingSuggestion,
  designPages?: unknown,
): PendingSuggestion | undefined {
  if (!status || isPlanningActive(status)) return;
  if (wasPlanningStopped(status)) {
    return {
      ...pending,
      agents: ["continue"],
      buttons: [{ key: "continue", action: "resume_design", label: "Continue" }],
    };
  }
  const retryButton = pending.buttons?.find(
    (button) => button?.key === "start" && /^retry planning$/i.test(button.label),
  );
  const failed = status.run_status === "failed" ||
    ["error", "failed"].includes(status.pipeline_run_status ?? "");
  if (status.pipeline_run_status === "completed") return;
  const designRetry = designRetryAction(designPages);
  if (status.run_status === "completed" && !designRetry && !status.failure_action && !status.failed_step) return;
  if (!status.failure_action && !status.failed_step && !failed && !retryButton && !designRetry) return;

  return {
    ...pending,
    agents: [PLANNING_RETRY],
    buttons: [{ key: PLANNING_RETRY, label: status.failure_action?.label || designRetry?.label || retryButton?.label || "Retry" }],
  };
}

export async function getPlanningRecoverySuggestion(
  client: Pick<ReturnType<typeof createApiClient>, "getDesignPages">,
  projectId: string,
  status: PlanningStatus | undefined,
  pending: PendingSuggestion,
) {
  const pages = status && !isPlanningActive(status) && !wasPlanningStopped(status) &&
    status.pipeline_run_status !== "completed" && !status.failure_action
    ? await client.getDesignPages(projectId).catch(() => undefined)
    : undefined;
  return planningRecoverySuggestion(status, pending, pages);
}

export async function runPlanningRetry(
  client: Pick<ReturnType<typeof createApiClient>, "getProjectStatus" | "getPlanningStatus" | "retryPlanning"> & Partial<Pick<ReturnType<typeof createApiClient>, "getDesignPages">>,
  projectId: string,
  options: { timeoutMs?: number; signal?: AbortSignal; onStarted?: () => void; requestedLabel?: string } = {},
): Promise<string> {
  if (retriesInFlight.has(projectId)) return "Planning Retry is already in progress.";
  retriesInFlight.add(projectId);
  try {
    const [planning, project] = await Promise.all([
      client.getPlanningStatus(projectId),
      client.getProjectStatus(projectId),
    ]);
    const pending = extractPendingSuggestion(project.pending_suggested_agents);
    if (!isPlanningActive(planning) && wasPlanningStopped(planning)) {
      return "Planning was stopped. Choose **Continue** to resume.";
    }
    if (planning.failure_action && !isPlanningActive(planning)) {
      return `**${planning.failure_action.label}**\n\nReview and send this requirements change to continue planning:\n\n${planning.failure_action.content}`;
    }
    const recovery = client.getDesignPages
      ? await getPlanningRecoverySuggestion({ getDesignPages: client.getDesignPages }, projectId, planning, pending)
      : planningRecoverySuggestion(planning, pending);
    if (!recovery) {
      return isPlanningActive(planning) ? "Planning is already running." : "Planning Retry is no longer available.";
    }

    const label = recovery.buttons?.[0]?.label;
    if (options.requestedLabel && options.requestedLabel !== label) {
      return `**${options.requestedLabel}** is unavailable. The current action is **${label}**.`;
    }
    const action = [FIRST_PAGE_RETRY, FAILED_PAGES_RETRY].find((candidate) => candidate.label === label);

    options.signal?.throwIfAborted();
    let runId: string;
    try {
      runId = await client.retryPlanning(projectId, pending.sessionId || undefined, action);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 422 ||
          !error.message.includes("Action button is not currently available")) throw error;
      const current = await client.getPlanningStatus(projectId);
      if (!isPlanningActive(current) && wasPlanningStopped(current)) return "Planning was stopped. Choose **Continue** to resume.";
      return isPlanningActive(current) ? "Planning is already running." : "Planning Retry is no longer available. Check project status for the current action.";
    }

    options.onStarted?.();
    const deadline = Date.now() + (options.timeoutMs ?? 0);
    do {
      options.signal?.throwIfAborted();
      const current = await client.getPlanningStatus(projectId);
      if (current.pipeline_run_id === runId && !isPlanningActive(current)) {
        if (current.pipeline_run_status === "completed") return "Planning Retry completed.";
        if (current.pipeline_run_status === "paused_review") return "Planning is ready for review. Check project status for the next action.";
        if (current.pipeline_run_status === "paused_credits") return "Planning is paused for insufficient credits.";
        if (current.failed_step || ["error", "failed", "cancelled"].includes(current.pipeline_run_status ?? "") || current.run_status === "failed") {
          return current.failure_action
            ? `Planning stopped. Check project status for **${current.failure_action.label}**.`
            : "Planning stopped again. Check project status to retry the failed step.";
        }
      }
      if (Date.now() >= deadline) break;
      await delay(Math.min(2000, deadline - Date.now()), undefined, { signal: options.signal });
    } while (Date.now() < deadline);
    return "Planning Retry started. Check project status for the latest progress.";
  } finally {
    retriesInFlight.delete(projectId);
  }
}
