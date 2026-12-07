import assert from "node:assert/strict";
import test from "node:test";
import { followScheduledActions } from "./auto-run-polling.ts";

function status(messageId: string, agent: string, label?: string) {
  return {
    id: "project",
    phase: "unknown" as const,
    pending_suggested_agents: {
      message_id: messageId,
      agents: agent ? [agent] : [],
      buttons: label ? [{ kind: "auto_run", payload: { entry_id: label, label } }] : [],
    },
  };
}

test("follows each scheduled stage and leaves the untimed build action for the user", async () => {
  const results = [
    status("one", "plan_all"),
    status("", ""),
    status("two", "continue"),
    status("two", "continue", "Generate First Page"),
    status("two", "continue"),
    status("three", "continue", "Generate Architecture"),
    status("four", "start_building"),
    status("four", "start_building"),
  ];
  const announcements: string[] = [];
  const result = await followScheduledActions({
    async getProjectStatus() {
      const next = results.shift();
      assert.ok(next);
      return next;
    },
    async getPlanningStatus() {
      return { is_active: false };
    },
    async getBuildPhaseExecutionState() {
      return { can_start: false, all_completed: false };
    },
  }, "project", status("one", "plan_all", "Start"), "model", {
    timeoutMs: 1_000,
    intervalMs: 0,
    onProgress: (label) => announcements.push(label),
  });
  assert.deepEqual(announcements, ["Start", "Generate First Page", "Generate Architecture"]);
  assert.deepEqual(result.status.pending_suggested_agents?.agents, ["start_building"]);
  assert.equal(result.timedOut, false);
  assert.equal(results.length, 0);
});

test("explicit Start follows queued planning even before the first downstream timer", async () => {
  const results = [
    status("start", "plan_all"),
    status("page", "continue", "Generate First Page"),
    status("", ""),
  ];
  const announcements: string[] = [];
  const result = await followScheduledActions({
    async getProjectStatus() {
      const next = results.shift();
      assert.ok(next);
      return next;
    },
    async getPlanningStatus() {
      return { is_active: false, pm_step_status: results.length ? "pending" : "done" };
    },
    async getBuildPhaseExecutionState() {
      return { can_start: true, all_completed: false, current_phase: { id: "build" }, runnable_tasks: [{}] };
    },
  }, "project", status("start", "plan_all"), "model", {
    afterStart: true,
    timeoutMs: 1_000,
    intervalMs: 0,
    onProgress: (label) => announcements.push(label),
  });
  assert.deepEqual(announcements, ["Generate First Page"]);
  assert.deepEqual(result.status.pending_suggested_agents?.agents, ["start_building", "review"]);
});

test("build readiness takes precedence over a stopped planning snapshot", async () => {
  const current = status("stop", "continue");
  const result = await followScheduledActions({
    async getProjectStatus() { return current; },
    async getPlanningStatus() {
      return { is_active: false, pipeline_run_status: "cancelled", cancelled_phase: "auto", pm_step_status: "done" };
    },
    async getBuildPhaseExecutionState() {
      return { can_start: true, all_completed: false, current_phase: { id: "build" }, runnable_tasks: [{}] };
    },
  }, "project", current, "model", { afterStart: true, timeoutMs: 1000, intervalMs: 0 });
  assert.deepEqual(result.status.pending_suggested_agents?.agents, ["start_building", "review"]);
});
