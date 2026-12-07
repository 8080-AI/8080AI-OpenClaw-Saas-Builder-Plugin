import { getPlanningRecoverySuggestion, planningRecoverySuggestion } from "./planning-retry.ts";
import { hasStartAction } from "./manual-start.ts";
import { setTimeout as delay } from "node:timers/promises";
import { AuthError, type ProjectStatus } from "./api-client.ts";
import { getBuildTasksReadiness } from "./build-readiness.ts";
import { extractPendingSuggestion } from "./suggested-agents.ts";
import { log } from "../logger.ts";

type PollingClient = Parameters<typeof getBuildTasksReadiness>[0] & {
  getDesignPages?(projectId: string): Promise<unknown>;
  getProjectStatus(projectId: string, options?: { requireAutoRuns?: boolean }): Promise<ProjectStatus>;
};

function getActionIdentity(pending: ReturnType<typeof extractPendingSuggestion>): string {
  return JSON.stringify([
    pending.messageId,
    [...pending.agents].sort(),
    pending.buttons?.filter((button) => button?.kind !== "auto_run")
      .map((button) => JSON.stringify([button?.key, button?.label])).sort() ?? [],
  ]);
}

export async function followScheduledActions(
  client: PollingClient,
  projectId: string,
  initialStatus: ProjectStatus,
  model: string,
  options: { timeoutMs: number; signal?: AbortSignal; onProgress?: (label: string) => void; intervalMs?: number; afterStart?: boolean },
): Promise<{ status: ProjectStatus; followed: boolean; timedOut: boolean }> {
  let status = initialStatus;
  let pending = extractPendingSuggestion(status.pending_suggested_agents);
  let scheduled = pending.buttons?.find((button) => button?.kind === "auto_run");
  if (!scheduled && !options.afterStart) return { status, followed: false, timedOut: false };

  const deadline = Date.now() + options.timeoutMs;
  let lastTimedAction = scheduled ? getActionIdentity(pending) : undefined;
  let announcedEntry: string | undefined;
  let untimedAction: string | undefined;

  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    if (scheduled && scheduled.payload.entry_id !== announcedEntry) {
      announcedEntry = scheduled.payload.entry_id;
      options.onProgress?.(scheduled.payload.label);
    }

    await delay(Math.min(options.intervalMs ?? 2000, Math.max(0, deadline - Date.now())), undefined, {
      signal: options.signal,
    });

    try {
      status = await client.getProjectStatus(projectId, { requireAutoRuns: true });
    } catch (error) {
      if (error instanceof AuthError) throw error;
      log.info("Scheduled action status poll failed", { projectId, error });
      continue;
    }

    options.signal?.throwIfAborted();
    pending = extractPendingSuggestion(status.pending_suggested_agents);
    scheduled = pending.buttons?.find((button) => button?.kind === "auto_run");
    const planningStatus = await client.getPlanningStatus(projectId).catch((error) => {
      if (error instanceof AuthError) throw error;
      return undefined;
    });
    // Between stages, the previous suggestion can remain visible after its
    // timer fires. Wait for a new checkpoint or authoritative build readiness.
    const recovery = client.getDesignPages
      ? await getPlanningRecoverySuggestion({ getDesignPages: client.getDesignPages }, projectId, planningStatus, pending)
      : planningRecoverySuggestion(planningStatus, pending);
    const readiness = scheduled && !recovery ? null : await getBuildTasksReadiness({
      getBuildPhaseExecutionState: (id, tier) => client.getBuildPhaseExecutionState(id, tier),
      getPlanningStatus: (id) => planningStatus ? Promise.resolve(planningStatus) : client.getPlanningStatus(id),
    }, projectId, model).catch((error) => {
      if (error instanceof AuthError) throw error;
      return null;
    });
    if (readiness?.canStart) {
      return {
        status: {
          ...status,
          pending_suggested_agents: { ...pending, agents: ["start_building", "review"] },
        },
        followed: true,
        timedOut: false,
      };
    }

    if (recovery) {
      return {
        status: { ...status, pending_suggested_agents: recovery },
        followed: true,
        timedOut: false,
      };
    }
    if (scheduled) {
      untimedAction = undefined;
      if (pending.agents.length > 0) lastTimedAction = getActionIdentity(pending);
      continue;
    }

    const candidate = getActionIdentity(pending);
    const planning = readiness?.planningStatus;
    const planningInProgress = planning?.is_active === true ||
      planning?.run_status === "queued" || planning?.run_status === "running";
    if (pending.agents.length > 0 && !hasStartAction(pending.agents) &&
      candidate !== lastTimedAction && !planningInProgress) {
      // Project details and timers come from separate requests. Confirm the
      // new action stays untimed across a second snapshot before exposing it.
      if (untimedAction === candidate) return { status, followed: true, timedOut: false };
      untimedAction = candidate;
    } else {
      untimedAction = undefined;
    }
  }

  return { status, followed: true, timedOut: true };
}
