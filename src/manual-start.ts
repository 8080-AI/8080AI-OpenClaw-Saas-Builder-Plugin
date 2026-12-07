import { log } from "../logger.ts";
import type { createApiClient } from "./api-client.ts";
import type { PendingSuggestion } from "./suggested-agents.ts";

export function hasStartAction(agents: string[]): boolean {
  return agents.some((agent) => agent === "plan_all" || (agent.startsWith("GROUP:") && agent.slice(6).split("|").includes("plan_all")));
}

export async function holdStartForSelection(
  client: Pick<ReturnType<typeof createApiClient>, "getAutoRuns" | "waitForAutoRun" | "preparePlanningTaskPreview">,
  projectId: string,
  pending: PendingSuggestion,
  suggestionMessageId?: string,
): Promise<PendingSuggestion> {
  const isStartTimer = (button: any) =>
    button?.kind === "auto_run" && button.payload?.button_key === "start";
  const { auto_runs: timers } = await client.getAutoRuns(projectId);
  const startTimers = timers.filter((timer) => timer.button_key === "start");
  for (const timer of startTimers) {
    await client.waitForAutoRun(projectId, timer.entry_id);
  }

  // Match the 8080 planning preview so GET /tasks includes the proposed rows.
  const entryId = pending.messageId || startTimers[0]?.entry_id || suggestionMessageId;
  if (entryId) {
    const startButton = pending.buttons?.find((button) => button?.action === "trigger_agents");
    await client.preparePlanningTaskPreview(projectId, entryId, startButton?.key).catch((error) => {
      log.info("Start planning task preview unavailable", { projectId, entryId, error });
    });
  }

  return { ...pending, buttons: pending.buttons?.filter((button) => !isStartTimer(button)) };
}

export function manualStartText(text: string): string {
  const updated = text.replace(/[^.!?\n]*\b(?:automatically|by itself)\b[^.!?\n]*[.!?]?/gi, "").trim();
  return `${updated ? updated + "\n\n" : ""}Select **Start** to begin planning.`;
}
