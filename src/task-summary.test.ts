import test from "node:test";
import assert from "node:assert/strict";
import { formatProjectTasks } from "./task-summary.ts";

test("formatProjectTasks groups all tasks returned by /tasks", () => {
  const result = formatProjectTasks("project-123", [
    {
      task_number: 2,
      title: "Wire calculator operations",
      description: "Support addition and subtraction.",
      status: "ai_in_progress",
      role: "Frontend Agent",
      priority: "high",
      effort_days: 1,
    },
    {
      task_number: 1,
      title: "Create calculator layout",
      status: "todo",
    },
    { task_number: 3, title: "Create UI", status: "backlog" },
    { task_number: 4, title: "Write requirements", status: "done" },
    { task_number: 5, title: "Archived draft", status: "cancelled" },
  ]);

  assert.equal(result.totalTasks, 5);
  assert.deepEqual(result.statusCounts, { backlog: 1, todo: 1, ai_in_progress: 1, done: 1, cancelled: 1 });
  assert.match(result.text, /### Task List/);
  assert.match(result.text, /#### To Do \(1\)/);
  assert.match(result.text, /#1 Create calculator layout/);
  assert.match(result.text, /#### Backlog \(1\)\n\n1\. #3 Create UI/);
  assert.match(result.text, /#### AI In Progress \(1\)\n\n1\. #2 Wire calculator operations/);
  assert.match(result.text, /#### Done \(1\)\n\n1\. #4 Write requirements/);
  assert.match(result.text, /#### Cancelled \(1\)\n\n1\. #5 Archived draft/);
  assert.doesNotMatch(result.text, /Role:|Priority:|Effort:|Support addition/);
});

test("formatProjectTasks explains when /tasks has no tasks", () => {
  const result = formatProjectTasks("project-empty", { tasks: [] });

  assert.equal(result.totalTasks, 0);
  assert.deepEqual(result.statusCounts, {});
  assert.equal(
    result.text,
    "### Task List\n\nProject: `project-empty`\n\nNo tasks are available."
  );
});

test("formatProjectTasks accepts wrapped API responses and ignores invalid entries", () => {
  const result = formatProjectTasks("project-wrapped", {
    data: [null, "invalid", { task_number: "A-1", title: "Deploy", status: "todo" }],
  });

  assert.equal(result.totalTasks, 1);
  assert.deepEqual(result.statusCounts, { todo: 1 });
  assert.match(result.text, /#A-1 Deploy/);
});
