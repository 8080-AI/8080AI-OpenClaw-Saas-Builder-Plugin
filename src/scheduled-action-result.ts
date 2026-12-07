import { getBuildTasksReadiness } from "./build-readiness.ts";
import { formatProjectTasks } from "./task-summary.ts";
import { exactToolResult } from "./exact-response.ts";
import { requireAuthenticatedClient, determineContinueButtonLabel } from "./api-client.ts";
import { followScheduledActions } from "./auto-run-polling.ts";
import { buildSuggestedAgentsPresentation, buildSuggestedAgentsText } from "./review-continue.ts";
import { extractPendingSuggestion } from "./suggested-agents.ts";
import { writeLatestSuggestions } from "./suggestions-state.ts";

export async function getScheduledActionResult(
  client: Awaited<ReturnType<typeof requireAuthenticatedClient>>,
  projectId: string,
  model: string,
  options: {
    stateDir: string;
    sessionId: string;
    timeoutMs: number;
    signal?: AbortSignal;
    afterStart?: boolean;
    onProgress?: (label: string) => void;
  },
) {
  const status = await client.getProjectStatus(projectId).catch(() => null);
  if (!status && !options.afterStart) return;

  const result = await followScheduledActions(client, projectId, status ?? { id: projectId, phase: "unknown" }, model, options);
  if (!result.followed) return;

  const tasks = result.timedOut ? null : await client.getTasks(projectId).catch(() => null);
  let pending = extractPendingSuggestion(result.status.pending_suggested_agents);
  if (!result.timedOut && pending.agents.includes("continue")) {
    const readiness = await getBuildTasksReadiness(client, projectId, model).catch(() => null);
    if (readiness?.canStart) pending = { ...pending, agents: ["start_building", "review"], buttons: undefined };
  }
  const agents = result.timedOut ? [] : pending.agents;
  await writeLatestSuggestions(options.stateDir, options.sessionId, {
    projectId,
    agents,
    messageId: pending.messageId,
    buttons: result.timedOut ? undefined : pending.buttons,
  });

  if (result.timedOut) {
    return {
      content: [{ type: "text" as const, text: "8080.ai is still working. Check the project status for the next available action." }],
      details: { status: "running", projectId, agents },
    };
  }

  const label = agents.includes("continue") ? await determineContinueButtonLabel(client, projectId) : undefined;
  const actions = buildSuggestedAgentsText(projectId, agents, "", label, pending.buttons);
  return exactToolResult(
    tasks ? `${formatProjectTasks(projectId, tasks).text}\n\n${actions}` : actions,
    { status: "complete", projectId, agents },
    buildSuggestedAgentsPresentation(projectId, agents, "", label, pending.buttons),
  );
}
