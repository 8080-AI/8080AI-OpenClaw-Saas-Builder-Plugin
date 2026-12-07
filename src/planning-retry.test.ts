import assert from "node:assert/strict";
import test from "node:test";
import { createApiClient } from "./api-client.ts";
import { followScheduledActions } from "./auto-run-polling.ts";
import { PLANNING_RETRY, planningRecoverySuggestion, runPlanningRetry } from "./planning-retry.ts";
import { buildSuggestedAgentChoices } from "./review-continue.ts";

const pending = {
  agents: ["plan_all"],
  buttons: [{ key: "start", label: "Retry Planning" }],
  sessionId: "session",
  messageId: "message",
};
const project = { id: "project", phase: "planning" as const, pending_suggested_agents: pending };

test("stops the Start poll and surfaces the retry action instead of Start", async () => {
  const result = await followScheduledActions({
    async getProjectStatus() { return project; },
    async getPlanningStatus() { return { is_active: false, pipeline_run_status: "pending" }; },
    async getBuildPhaseExecutionState() { throw new Error("Expected the failure to take precedence"); },
  }, "project", project, "model", { timeoutMs: 1000, intervalMs: 0, afterStart: true });

  assert.equal(result.timedOut, false);
  assert.deepEqual(result.status.pending_suggested_agents?.agents, [PLANNING_RETRY]);
  assert.equal(buildSuggestedAgentChoices("project", [PLANNING_RETRY], undefined,
    result.status.pending_suggested_agents?.buttons as [])[0]?.label, "Retry Planning");
  assert.equal(planningRecoverySuggestion({ is_active: true }, pending), undefined);
});

test("registers a single click even after a network failure and resumes with the returned invocation ID", async (t) => {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("X-OpenClaw-API-Key"), "test-key");
    requests.push({ path: new URL(url).pathname, body: JSON.parse(init.body as string) });
    if (requests.length === 1) throw new TypeError("Connection interrupted");
    if (requests.length === 2) return Response.json({ id: "registered-click", planning_run_id: "run", session_id: "registered-session" });
    return Response.json({ status: "queued" });
  });
  const client = createApiClient({ apiBaseUrl: "http://localhost:3000/api/v1", apiKey: "test-key" });
  let reads = 0;
  const outcome = await runPlanningRetry({
    retryPlanning: client.retryPlanning,
    async getProjectStatus() { return project; },
    async getPlanningStatus() {
      return reads++ === 0
        ? { is_active: false, pipeline_run_status: "pending" }
        : { is_active: false, pipeline_run_status: "completed", pipeline_run_id: "run" };
    },
  }, "project");
  assert.equal(outcome, "Planning Retry completed.");
  assert.equal(requests.length, 3);
  const [first, second, resume] = requests;
  assert.equal(first.path, "/api/v1/projects/project/action-bar-invocations");
  assert.match(String(first.body.invocation_id), /^[a-f0-9-]{36}$/);
  assert.deepEqual(first, second);
  assert.deepEqual(first.body, {
    entry_id: null, phase: "auto", button_key: "continue", session_id: "session",
    invocation_id: first.body.invocation_id, displayed_label: "Retry",
  });
  assert.deepEqual(resume, {
    path: "/api/v1/chat/resume-design",
    body: { project_id: "project", phase: "auto", session_id: "registered-session", planning_action_invocation_id: "registered-click" },
  });
});

test("shows Continue after Stop even when the checkpoint says failed", async () => {
  const stopped = {
    is_active: false,
    cancelled_phase: "auto",
    pipeline_run_status: "cancelled",
    run_status: "failed",
  };
  const action = planningRecoverySuggestion(stopped, pending);
  assert.deepEqual(action?.agents, ["continue"]);
  assert.equal(buildSuggestedAgentChoices("project", ["continue"], undefined, action?.buttons)[0]?.label, "Continue");
  const outcome = await runPlanningRetry({
    async getPlanningStatus() { return stopped; },
    async getProjectStatus() { return project; },
    async retryPlanning() { assert.fail("Stop must use Continue"); },
  }, "project");
  assert.match(outcome, /Choose \*\*Continue\*\*/);
});

test("submits the matching design retry label and phase for first and remaining pages", async (t) => {
  for (const [pages, label, phase] of [
    [[{ generation_status: "failed" }], "Retry First Page", "first_page"],
    [[{ generation_status: "completed" }, { generation_status: "failed" }], "Retry Failed Pages", "auto"],
  ] as const) {
    await t.test(label, async (subtest) => {
      const requests: Record<string, unknown>[] = [];
      subtest.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        return requests.length === 1
          ? Response.json({ id: "press", planning_run_id: "run", session_id: "session" })
          : Response.json({ status: "queued" });
      });
      const client = createApiClient({ apiBaseUrl: "http://localhost:3000/api/v1", apiKey: "test-key" });
      let reads = 0;
      const result = await runPlanningRetry({
        retryPlanning: client.retryPlanning,
        async getProjectStatus() { return project; },
        async getDesignPages() { return pages; },
        async getPlanningStatus() {
          return reads++ === 0
            ? { is_active: false, pipeline_run_status: "paused_review", run_status: "completed" }
            : { is_active: false, pipeline_run_status: "completed", pipeline_run_id: "run" };
        },
      }, "project", { requestedLabel: label });
      assert.equal(result, "Planning Retry completed.");
      assert.equal(requests[0]?.displayed_label, label);
      assert.equal(requests[0]?.phase, phase);
      assert.equal(requests[1]?.phase, phase);
      assert.equal(requests[1]?.planning_action_invocation_id, "press");
    });
  }
});
