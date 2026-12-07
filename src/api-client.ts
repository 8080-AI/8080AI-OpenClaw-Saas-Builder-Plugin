// ---------------------------------------------------------------------------
// 8080.ai API Client

// ---------------------------------------------------------------------------
import { randomUUID } from "node:crypto";
import { createParser } from "eventsource-parser";
import { ApiKeyExpiredError, readApiKey } from "./api-key.ts";
import { extractEventSuggestion, type PendingSuggestion } from "./suggested-agents.ts";
import { log } from "../logger.ts";

export type AutoRunEntry = {
  entry_id: string;
  session_id?: string;
  kind?: string;
  button_key: string;
  label: string;
  status: string;
  fire_at: string;
  reason?: string | null;
};

export type AutoRunsResponse = {
  server_now?: string;
  auto_runs: AutoRunEntry[];
};

export type BuildPhaseExecutionState = {
  can_start: boolean;
  blocking_reason?: string | null;
  all_completed: boolean;
  current_phase?: ({ id?: string; [key: string]: unknown }) | null;
  runnable_tasks?: unknown[];
  [key: string]: unknown;
};

export type PlanningStatus = {
  is_active: boolean;
  pm_step_status?: string | null;
  run_status?: string | null;
  pipeline_run_status?: string | null;
  cancelled_phase?: string | null;
  pipeline_run_id?: string | null;
  failed_step?: string | null;
  failure_message?: string | null;
  failure_action?: { label: string; content: string } | null;
  [key: string]: unknown;
};

function normalizeAutoRuns(data: unknown): AutoRunsResponse {
  if (!data || typeof data !== "object") return { auto_runs: [] };
  const record = data as Record<string, unknown>;
  const autoRuns = Array.isArray(record.auto_runs)
    ? record.auto_runs.filter((entry): entry is AutoRunEntry => {
      if (!entry || typeof entry !== "object") return false;
      const candidate = entry as Record<string, unknown>;
      return (
        typeof candidate.entry_id === "string" &&
        typeof candidate.button_key === "string" &&
        typeof candidate.label === "string" &&
        candidate.status === "scheduled" &&
        typeof candidate.fire_at === "string" &&
        Number.isFinite(Date.parse(candidate.fire_at))
      );
    })
    : [];

  return {
    server_now: typeof record.server_now === "string" ? record.server_now : undefined,
    auto_runs: autoRuns,
  };
}

function attachAutoRunsToPendingSuggestions(pending: unknown, data: AutoRunsResponse): Record<string, unknown> | null {
  const record = pending && typeof pending === "object"
    ? pending as Record<string, unknown>
    : {};
  const existingButtons = Array.isArray(record.buttons)
    ? record.buttons.filter((button) => {
      return !button || typeof button !== "object" || (button as Record<string, unknown>).kind !== "auto_run";
    })
    : [];
  const autoRunButtons = data.auto_runs.map((entry) => ({
    key: entry.button_key,
    kind: "auto_run",
    label: "Wait",
    action: "wait_auto_run",
    payload: {
      ...entry,
      server_now: data.server_now,
    },
  }));

  if (Object.keys(record).length === 0 && autoRunButtons.length === 0) return null;

  return {
    ...record,
    buttons: [...existingButtons, ...autoRunButtons],
  };
}

export function isStartBuildingAgent(agent: string): boolean {
  return agent === "start_building" || agent === "start_build";
}

export function filterStartBuildingAgents(agents: string[], allowStartBuilding: boolean): string[] {
  const filtered = allowStartBuilding ? agents : agents.filter(agent => !isStartBuildingAgent(agent));
  if (agents.some(isStartBuildingAgent) || filtered.length !== agents.length) {
    log.info("start_building filter", { allowStartBuilding, before: agents, after: filtered });
  }
  return filtered;
}

export function isPauseForReviewText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const normalized = text.toLowerCase();
  const mentionsReview = /\breview\b/.test(normalized);
  const mentionsContinue = /\bcontinue\b/.test(normalized);
  const mentionsReadyForReview = /ready\s+for\s+review/.test(normalized);
  const mentionsClickActions = /click\s+review/.test(normalized) || /click\s+continue/.test(normalized);

  return mentionsReview && mentionsContinue && (mentionsReadyForReview || mentionsClickActions);
}

export function isReviewArchitectureStartBuildingChatMessage(data: unknown): boolean {
  if (typeof data === "string") {
    return /Review the design and architecture and start building/i.test(data);
  }
  if (!data || typeof data !== "object") return false;
  const event = data as Record<string, unknown>;
  return [event.content, event.message, event.summary].some(isReviewArchitectureStartBuildingChatMessage);
}

export function isReviewBuildSystemMessage(projectId: string, data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const message = data as Record<string, unknown>;
  return (
    message.project_id === projectId &&
    message.author === "system" &&
    isReviewArchitectureStartBuildingChatMessage(message.content)
  );
}

function extractChatMessages(data: unknown): ChatMessage[] {
  if (Array.isArray(data)) return data as ChatMessage[];
  if (!data || typeof data !== "object") return [];
  const obj = data as Record<string, unknown>;
  for (const key of ["messages", "data", "items", "results"]) {
    if (Array.isArray(obj[key])) return obj[key] as ChatMessage[];
  }
  return [];
}

function getPauseForReviewStatus(data: Record<string, unknown>): { status: string; triggered_by?: string } | null {
  if (data.status === "paused_for_review") {
    return {
      status: "paused_for_review",
      triggered_by: typeof data.triggered_by === "string" ? data.triggered_by : undefined,
    };
  }

  if (
    isPauseForReviewText(data.content) ||
    isPauseForReviewText(data.message) ||
    isPauseForReviewText(data.summary)
  ) {
    return {
      status: "paused_for_review",
      triggered_by: typeof data.triggered_by === "string" ? data.triggered_by : undefined,
    };
  }

  return null;
}

function debugResponseSummary(label: string, data: unknown): string {
  if (data === null || data === undefined) return `${label}=null`;
  if (Array.isArray(data)) return `${label}=array length=${data.length}`;
  if (typeof data === "object") {
    const keys = Object.keys(data as Record<string, unknown>);
    const arrayFields = keys
      .filter((key) => Array.isArray((data as Record<string, unknown>)[key]))
      .map((key) => `${key}:${((data as Record<string, unknown>)[key] as unknown[]).length}`)
      .join(",");
    return `${label}=object keys=${keys.length}${arrayFields ? ` arrays=[${arrayFields}]` : ""}`;
  }
  return `${label}=${typeof data}`;
}

function hasGeneratedData(data: unknown): boolean {
  if (!data) return false;
  if (Array.isArray(data)) return data.length > 0;
  if (typeof data === "object") {
    return Object.values(data).some((value) => Array.isArray(value) && value.length > 0);
  }
  return false;
}

function previewLogText(value: unknown, maxLength = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function summarizeAgentLogs(logs: AgentLog[], limit = 5) {
  return [...logs]
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, limit)
    .map((entry) => ({
      action: entry.action,
      agent_type: entry.agent_type,
      summary: entry.summary,
      created_at: entry.created_at,
      message_id: entry.message_id,
    }));
}

export function isCompletedAgentLog(entry: AgentLog | undefined): boolean {
  if (!entry) return false;
  if (entry.action === "completed") return true;
  if (typeof entry.summary !== "string") return false;
  return /^completed\b/i.test(entry.summary.trim());
}

function isDesignAgentLog(entry: AgentLog): boolean {
  return entry.agent_type === "Design Agent" || entry.agent_type === "Design" || entry.agent_type === "Page Designer";
}

function inferExpectedDesignPageCount(logs: AgentLog[]): number | undefined {
  let expected: number | undefined;

  for (const log of logs) {
    if (!isDesignAgentLog(log) || typeof log.summary !== "string") continue;
    const summary = log.summary;
    const foundMatch = summary.match(/\bfound\s+(\d+)\s+pages?\b/i);
    const processingMatch = summary.match(/\bprocessing\s+(\d+)\s+pages?\b/i);
    const progressMatch = summary.match(/\b\d+\s*\/\s*(\d+)\b/);
    const rawCount = foundMatch?.[1] ?? processingMatch?.[1] ?? progressMatch?.[1];
    const count = rawCount ? Number.parseInt(rawCount, 10) : NaN;
    if (Number.isFinite(count) && count > 0) {
      expected = Math.max(expected ?? 0, count);
    }
  }

  return expected;
}

export function getDesignPageRecords(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.filter((page): page is Record<string, unknown> => Boolean(page) && typeof page === "object");
  }
  if (!data || typeof data !== "object") return [];

  for (const value of Object.values(data as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const pages = value.filter((page): page is Record<string, unknown> => Boolean(page) && typeof page === "object");
    if (pages.length > 0) return pages;
  }

  return [];
}

function isCompletedDesignPageRecord(page: Record<string, unknown>): boolean {
  if (page.generation_failed === true || page.credit_blocked === true) return false;

  const sectionsDone = typeof page.sections_done === "number" ? page.sections_done : undefined;
  const sectionsTotal = typeof page.sections_total === "number" ? page.sections_total : undefined;
  const phase = typeof page.generation_phase === "string" ? page.generation_phase.toLowerCase() : "";
  const isReviewPhase = ["review", "reviewing"].some((token) => phase.includes(token));
  const hasRenderableOutput = Boolean(
    page.compiled_html || page.jsx_content || page.screenshot_url || page.screenshot_thumb_url
  );

  if (sectionsTotal !== undefined && sectionsTotal > 0) {
    const sectionsComplete = sectionsDone !== undefined && sectionsDone >= sectionsTotal;
    if (sectionsComplete && isReviewPhase && hasRenderableOutput) return true;
    if (page.generation_in_progress === true) return false;
    return sectionsComplete;
  }

  if (page.generation_in_progress === true && !(isReviewPhase && hasRenderableOutput)) return false;
  if (phase && !["complete", "completed", "done", "screenshot", "review"].some((token) => phase.includes(token))) {
    return false;
  }

  return hasRenderableOutput;
}

export function hasCompletedDesignPages(data: unknown): boolean {
  const pages = getDesignPageRecords(data);
  if (pages.length === 0) return false;

  return pages.every(isCompletedDesignPageRecord);
}

export async function determineContinueButtonLabel(
  client: {
    getAgentLogs(projectId: string): Promise<AgentLog[]>;
    getDesignPages?(projectId: string): Promise<unknown>;
    getTasks?(projectId: string): Promise<unknown>;
    getArchitecture?(projectId: string): Promise<unknown>;
  },
  projectId: string
): Promise<string> {
  try {
    const [logs, tasks, architecture] = await Promise.all([
      client.getAgentLogs(projectId).catch(() => []),
      typeof client.getTasks === "function" ? client.getTasks(projectId).catch(() => null) : Promise.resolve(null),
      typeof client.getArchitecture === "function" ? client.getArchitecture(projectId).catch(() => null) : Promise.resolve(null),
    ]);
    if (hasGeneratedData(tasks) && hasGeneratedData(architecture)) {
      return "Continue";
    }

    let pages: Record<string, unknown>[] = [];
    let anyDesignPageCompleted = false;
    let allKnownDesignPagesCompleted = false;

    if (typeof client.getDesignPages === "function") {
      const designPages = await client.getDesignPages(projectId).catch(() => null);
      pages = getDesignPageRecords(designPages);
      anyDesignPageCompleted = pages.some(isCompletedDesignPageRecord);
      allKnownDesignPagesCompleted = pages.length > 0 && pages.every(isCompletedDesignPageRecord);
    }

    if (!Array.isArray(logs) || logs.length === 0) {
      return anyDesignPageCompleted ? "Generate All Pages" : "Continue";
    }

    const designAgentCompleted = logs.some((log) => {
      return isDesignAgentLog(log) && isCompletedAgentLog(log);
    });
    const expectedDesignPageCount = inferExpectedDesignPageCount(logs);
    const allExpectedDesignPagesCompleted = allKnownDesignPagesCompleted &&
      (!expectedDesignPageCount || pages.length >= expectedDesignPageCount);

    if (designAgentCompleted) {
      if (allExpectedDesignPagesCompleted) {
        return "Generate Architecture";
      } else {
        return "Generate All Pages";
      }
    }

    if (anyDesignPageCompleted) {
      return expectedDesignPageCount && allExpectedDesignPagesCompleted
        ? "Generate Architecture"
        : "Generate All Pages";
    }

    const hasDesignStartedOrCompleted = logs.some((log) => {
      return isDesignAgentLog(log) && (log.action === "started" || isCompletedAgentLog(log));
    });

    if (hasDesignStartedOrCompleted) {
      return "Continue";
    }

    const hasSrdCompleted = logs.some((log) => {
      const isSrdAgent = log.agent_type === "System Requirements Agent" || log.agent_type === "System Requirements";
      return isSrdAgent && isCompletedAgentLog(log);
    });

    const hasUserFlowCompleted = logs.some((log) => {
      const isUserFlowAgent = log.agent_type === "User Flow Planner Agent" || log.agent_type === "User Flow Planner";
      return isUserFlowAgent && isCompletedAgentLog(log);
    });

    if (hasSrdCompleted && hasUserFlowCompleted) {
      return "Generate First Page";
    }

    return "Continue";
  } catch {
    return "Continue";
  }
}


export async function checkGenerateFirstPageCondition(
  client: {
    getAgentLogs(projectId: string): Promise<AgentLog[]>;
    getDesignPages?(projectId: string): Promise<unknown>;
  },
  projectId: string
): Promise<boolean> {
  const label = await determineContinueButtonLabel(client, projectId);
  return label === "Generate First Page";
}

function normalizeAiChatModel(model: string | undefined): string | undefined {
  if (model === "large" || model === "super_large") return undefined;
  return model;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class AuthError extends ApiError {
  constructor(message = "Your 8080.ai API key expired or was rejected. Run `set api-key <api-key>`, then try again.") {
    super(401, message);
    this.name = "AuthError";
  }
}

export type Subscription = {
  plan_id: string;
  plan_name: string;
  status: string;
  credits_balance: number;
  renews_at: string | null;
  plan_config: {
    name: string;
    monthly_price: number;
    annual_price: number;
    monthly_credits: number;
    cpu_limit: number;
    ram_limit_gb: number;
    max_users: number;
    topup_price_per_credit: number;
    topup_price_per_credit_inr: number;
    features: string[];
  };
};

export type SubscriptionPlan = Record<string, unknown>;

export type UserProfile = {
  id: string;
  email: string;
  subscription_tier?: string;
  credits_balance?: number;
  [key: string]: unknown;
};

export function isFreePlanProfile(profile: UserProfile | null | undefined): boolean {
  return (profile?.subscription_tier ?? "free").toLowerCase() === "free";
}

export const AGENT_DISPLAY_NAMES: Record<string, string> = {
  'System Requirements Agent': '📋 Requirements',
  'Design Agent': '🎨 Design',
  'Project Manager': '📊 Tasks',
  'System Architect Agent': '🏗️ Architecture',
  'System Architect': '🏗️ Architecture',
  'User Flow Planner Agent': '🔀 User Flows',
  'User Flow Planner': '🔀 User Flows',
  'plan_all': 'Start',
  'start_build': 'Build Tasks',
  'start_building': 'Build Tasks',
  'continue': '▶️ Continue',
  'review': '🔍 Review',
};

export type Project = {
  id: string;
  title: string;
  status: string;
  created_at: string;
};

export type ProjectPhase =
  | "planning"
  | "requirements"
  | "building"
  | "complete"
  | "failed";

export type BuildStep = {
  name: string;
  status: "pending" | "in_progress" | "completed" | "failed" | string;
};

export type ChatMessage = {
  id: string;
  project_id?: string;
  content: string;
  author: "user" | "assistant" | "system";
  created_at: string;
};

export type AgentLog = {
  id: string;
  project_id: string;
  message_id: string | null;
  agent_type: string;
  summary: string | null;
  action: string;
  created_at: string;
};

export type ProjectStatus = {
  id: string;
  phase: ProjectPhase;
  status?: string;
  title?: string;
  activeAgent?: string;
  agentMessage?: string;
  requirementDocUrl?: string;
  error?: string;
  messages?: ChatMessage[];
  // Build step tracking
  current_step?: string;
  steps?: BuildStep[];
  progress?: number;
  // Suggested next agents from API (from ProjectDetailResponse)
  pending_suggested_agents?: Record<string, unknown> | null;
  // Raw fields that might come from API
  [key: string]: unknown;
};

type ClientOpts = {
  apiBaseUrl: string;
  apiKey: string;
};

function authHeaders(opts: ClientOpts): Record<string, string> {
  // Security: attach the saved OpenClaw API key only as an outbound auth header.
  // Logs record header presence and key length, never the credential value.
  log.info("api_client auth_headers", {
    openClawApiKeyHeader: "X-OpenClaw-API-Key",
    apiKeyLength: opts.apiKey.length,
  });
  return {
    "X-OpenClaw-API-Key": opts.apiKey,
  };
}

// Temporary diagnostic for local Retry testing.
async function fetchWithLocalConnectionLog(url: string, init: RequestInit): Promise<Response> {
  const origin = URL.canParse(url) ? new URL(url).origin : undefined;
  if (origin !== "http://localhost:3000" && origin !== "http://127.0.0.1:3000") {
    return fetch(url, init);
  }

  const method = init.method ?? "GET";
  log.info("[local connection] sending request", { origin, method });
  try {
    const response = await fetch(url, init);
    log.info("[local connection] received HTTP response", {
      origin,
      method,
      status: response.status,
      responseOrigin: URL.canParse(response.url) ? new URL(response.url).origin : undefined,
    });
    return response;
  } catch (error) {
    log.error("[local connection] request failed before receiving HTTP response", { origin, method });
    throw error;
  }
}

async function apiFetch(
  opts: ClientOpts,
  method: string,
  path: string,
  body?: unknown,
  requestOptions?: { jsonContentType?: boolean }
): Promise<unknown> {
  const url = `${opts.apiBaseUrl.replace(/\/$/, "")}${path}`;
  log.info("api_client request", {
    method,
    path,
    hasBody: body !== undefined,
    sendsOpenClawApiKeyHeader: true,
  });
  const res = await fetchWithLocalConnectionLog(url, {
    method,
    headers: {
      ...authHeaders(opts),
      ...(body !== undefined || requestOptions?.jsonContentType
        ? { "Content-Type": "application/json" }
        : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  log.info("api_client response", {
    method,
    path,
    status: res.status,
    ok: res.ok,
    middlewareLikelyCheckedApiKey: true,
  });

  if (res.status === 401) {
    log.info("api_client response unauthorized", {
      method,
      path,
      note: "Backend rejected credentials or OpenClaw API-key middleware returned 401.",
    });
    throw new AuthError("8080.ai rejected the OpenClaw API key. Confirm the backend route uses `require_user_or_openclaw_api_key` and the saved key exists in the same backend database.");
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let details: unknown;
    try {
      const text = await res.text();
      if (text) {
        msg += `: ${text}`;
        try {
          details = JSON.parse(text);
        } catch {
          details = text;
        }
      }
    } catch { }
    log.info("api_client response error_body", {
      method,
      path,
      status: res.status,
      messagePreview: msg.slice(0, 500),
      hadOpenClawApiKeyHeader: true,
    });
    throw new ApiError(res.status, msg, details);
  }

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (path === "/projects/") {
    log.info("/projects/ response sample", data?.[0] ?? "null");
  }
  // Debug log for project detail calls
  if (path.match(/^\/projects\/[^/]+$/) && path !== "/projects/") {
    const project = (data?.project ?? data) as Record<string, unknown> | undefined;
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const pendingSuggestedAgents = data?.pending_suggested_agents as Record<string, unknown> | null | undefined;
    log.info("Project detail response", {
      projectId: project?.id,
      status: project?.status,
      updatedAt: project?.updated_at,
      messagesCount: messages.length,
      hasPendingSuggestedAgents: Boolean(pendingSuggestedAgents),
      pendingSuggestedAgentsCount: Array.isArray(pendingSuggestedAgents?.agents)
        ? pendingSuggestedAgents.agents.length
        : 0,
    });
  }
  return data;
}

/**
 * Ensures the user has saved an OpenClaw API key.
 */
export async function requireAuthenticatedClient(stateDir: string, apiBaseUrl: string) {
  let apiKey: string | undefined;
  try {
    apiKey = (await readApiKey(stateDir))?.apiKey;
  } catch (err) {
    if (err instanceof ApiKeyExpiredError) {
      throw new AuthError("The API key is expired. Visit 8080.ai and generate a new api-key.");
    }
    throw err;
  }
  log.info("require_authenticated_client api_key_state", {
    hasApiKey: Boolean(apiKey),
    apiKeyLength: apiKey?.length ?? 0,
    willSendOpenClawApiKeyHeader: Boolean(apiKey),
  });

  if (!apiKey) {
    log.info("require_authenticated_client missing_credentials");
    throw new AuthError("Not authenticated. Run `set api-key <api-key>`.");
  }

  return createApiClient({
    apiKey,
    apiBaseUrl,
  });
}

export function createApiClient(opts: ClientOpts) {
  log.info("api_client created", {
    openClawApiKeyHeader: "X-OpenClaw-API-Key",
  });
  const get = (path: string) => apiFetch(opts, "GET", path);
  const post = (path: string, body?: unknown) =>
    apiFetch(opts, "POST", path, body);
  const fetchWithAuth = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    // Security: streaming requests use the same scoped OpenClaw API-key header
    // and never include the key value in logs.
    headers.set("X-OpenClaw-API-Key", opts.apiKey);
    log.info("api_client fetch_with_auth request", {
      method: init.method ?? "GET",
      url,
      sendsOpenClawApiKeyHeader: true,
      apiKeyLength: opts.apiKey.length,
    });
    const res = await fetchWithLocalConnectionLog(url, { ...init, headers });
    log.info("api_client fetch_with_auth response", {
      method: init.method ?? "GET",
      url,
      status: res.status,
      ok: res.ok,
      middlewareLikelyCheckedApiKey: true,
    });
    if (res.status !== 401) return res;

    log.info("api_client fetch_with_auth unauthorized", {
      method: init.method ?? "GET",
      url,
      note: "Backend rejected credentials or OpenClaw API-key middleware returned 401.",
    });
    return res;
  };

  return {
    async getSubscription(): Promise<Subscription> {
      return get("/subscription/current") as Promise<Subscription>;
    },

    async getSubscriptionPlans(): Promise<SubscriptionPlan[]> {
      const data = await get("/subscription/plans");
      return Array.isArray(data) ? data as SubscriptionPlan[] : [];
    },

    async getProfile(): Promise<UserProfile> {
      return get("/profile/") as Promise<UserProfile>;
    },

    async getCurrentUser(): Promise<Record<string, unknown>> {
      return get("/auth/me") as Promise<Record<string, unknown>>;
    },

    async getProjectCreditSource(projectId: string): Promise<Record<string, unknown> | null> {
      return get(`/projects/${projectId}/credit-source`) as Promise<Record<string, unknown> | null>;
    },

    // 8080.ai uses /projects/ (with slash) for listing
    async listProjects(): Promise<Project[]> {
      return get("/projects/") as Promise<Project[]>;
    },

    // 8080.ai creates projects by sending a first message to /chat/messages.
    // plan_auto: false means supervisor agents are NOT triggered automatically.
    // Users must manually trigger agents via /ai8080 select-button.
    async createProject(requirements: string): Promise<{ projectId: string }> {
      const res = (await post("/chat/messages", {
        content: requirements,
        plan_auto: false,
      })) as { project_id: string };

      return { projectId: res.project_id };
    },

    async streamProjectCreation(
      requirements: string,
      onToken: (text: string) => void,
      onRaw?: (raw: string) => void,
      onAgents?: (agents: string[], projectId: string, messageId: string) => void,
      options?: { model?: string; mediaUrls?: string[] }
    ): Promise<{ projectId: string }> {
      // 1. Create the project and initial message first
      const createRes = await post("/chat/messages", {
        content: requirements,
        plan_auto: false,
        media_urls: options?.mediaUrls,
      }) as { project_id: string };

      const projectId = createRes.project_id;
      log.info("Project created. Triggering AI stream...", { projectId });

      const triggerStream = async (model?: string): Promise<void> => {
        // 2. Trigger the AI response stream using the dedicated trigger endpoint
        const url = `${opts.apiBaseUrl.replace(/\/$/, "")}/chat/messages/ai/stream-trigger`;
        const body = model ? { project_id: projectId, model } : { project_id: projectId };
        log.info("streamProjectCreation trigger request", { projectId, body });
        const res = await fetchWithAuth(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify(body),
        });

        if (res.status === 401) throw new AuthError();
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try {
            msg += `: ${await res.text()}`;
          } catch { }
          throw new ApiError(res.status, msg);
        }

        if (!res.body) throw new Error("No response body in stream");

        await new Promise<void>((resolve, reject) => {
          let isDone = false;
          let accumulatedText = "";

          const parser = createParser({
            onEvent: (event) => {
              if (onRaw) onRaw(event.data);
              try {
                const data = JSON.parse(event.data);

                if (data.type === "token" && data.content) {
                  accumulatedText += data.content;
                  onToken(data.content);
                } else if (data.type === "error") {
                  const errorMsg = data.message || data.content || JSON.stringify(data);
                  log.info("streamProjectCreation SSE error", { projectId, model, error: errorMsg });
                  if (!isDone) {
                    isDone = true;
                    reject(new Error(String(errorMsg)));
                  }
                } else if ((data.type === "suggested_agents" || data.agents || data.suggestedAgents) && onAgents) {
                  const agentsData = data.agents || data.suggested_agents || data.suggestedAgents || [];
                  const agents = Array.isArray(agentsData) ? agentsData : Object.keys(agentsData);
                  if (agents.length > 0) {
                    onAgents(agents, projectId, data.message_id || data.messageId || "");
                  }
                }
              } catch (err) {
                log.info("Failed to parse streamProjectCreation SSE event data", event.data, err);
              }
            }
          });

          const reader = res.body!.getReader();
          const decoder = new TextDecoder("utf-8");

          function pump() {
            reader.read().then(({ done, value }) => {
              if (done) {
                if (!isDone) {
                  isDone = true;
                  resolve();
                }
                return;
              }
              if (value) {
                parser.feed(decoder.decode(value, { stream: true }));
              }
              if (!isDone) pump();
            }).catch(reject);
          }
          pump();
        });
      };

      const modelToSend = normalizeAiChatModel(options?.model);
      try {
        await triggerStream(modelToSend);
      } catch (err) {
        if (modelToSend) {
          log.info("streamProjectCreation retrying trigger with default model", {
            projectId,
            failedModel: modelToSend,
            error: err instanceof Error ? err.message : String(err),
          });
          await triggerStream(undefined);
        } else {
          throw err;
        }
      }

      return { projectId };
    },

    // 8080.ai uses /projects/{id} (no slash) for detail
    // API returns ProjectDetailResponse: { project: {...}, messages: [...], pending_suggested_agents: {...} }
    async getProjectStatus(projectId: string, options?: { requireAutoRuns?: boolean }): Promise<ProjectStatus> {
      const [raw, autoRuns] = await Promise.all([
        get(`/projects/${projectId}`) as Promise<Record<string, unknown>>,
        get(`/projects/${projectId}/auto-runs`)
          .then(normalizeAutoRuns)
          .catch((err) => {
            if (options?.requireAutoRuns) throw err;
            log.info("project_auto_runs fetch failed", {
              projectId,
              error: err instanceof Error ? err.message : String(err),
            });
            return { auto_runs: [] } as AutoRunsResponse;
          }),
      ]);

      // The API wraps project data inside a `project` field (ProjectDetailResponse).
      // Fall back to raw itself if the wrapper isn't present.
      const projectData = (raw.project ?? raw) as Record<string, unknown>;

      const status: ProjectStatus = {
        ...raw,                               // preserve every top-level field (messages, pending_suggested_agents, etc.)
        ...projectData,                       // overlay the project-level fields
        id: (projectData.id as string) ?? projectId,
        phase: (projectData.phase ?? projectData.status ?? "unknown") as ProjectPhase,
        status: projectData.status as string | undefined,
        title: (projectData.title ?? projectData.name ?? projectData.project_name) as string | undefined,
        activeAgent: (projectData.activeAgent ?? projectData.active_agent) as string | undefined,
        agentMessage: (projectData.agentMessage ?? projectData.agent_message) as string | undefined,
        requirementDocUrl: (projectData.requirementDocUrl ?? projectData.requirement_doc_url) as string | undefined,
        error: projectData.error as string | undefined,
        current_step: (projectData.current_step ?? projectData.currentStep ?? projectData.step) as string | undefined,
        steps: projectData.steps as BuildStep[] | undefined,
        progress: projectData.progress as number | undefined,
        // Extract pending_suggested_agents from the top-level response
        pending_suggested_agents: attachAutoRunsToPendingSuggestions(raw.pending_suggested_agents, autoRuns),
      };
      return status;
    },

    async getAutoRuns(projectId: string): Promise<AutoRunsResponse> {
      return normalizeAutoRuns(await get(`/projects/${projectId}/auto-runs`));
    },

    async getBuildPhaseExecutionState(
      projectId: string,
      modelTier: string = "super_large"
    ): Promise<BuildPhaseExecutionState> {
      const path =
        `/projects/${encodeURIComponent(projectId)}/build-phases/execution-state` +
        `?model_tier=${encodeURIComponent(modelTier)}`;
      log.info("build_phase_execution_state api request", { projectId, modelTier, path });
      const response = await get(path) as BuildPhaseExecutionState;
      log.info("build_phase_execution_state api response", {
        projectId,
        modelTier,
        canStart: response?.can_start,
        blockingReason: response?.blocking_reason,
        allCompleted: response?.all_completed,
        currentPhaseId: response?.current_phase?.id,
        runnableTaskCount: Array.isArray(response?.runnable_tasks) ? response.runnable_tasks.length : 0,
      });
      return response;
    },

    async getPlanningStatus(projectId: string): Promise<PlanningStatus> {
      const path = `/chat/planning-status?project_id=${encodeURIComponent(projectId)}`;
      log.info("planning_status api request", { projectId, path });
      const response = await get(path) as PlanningStatus;
      log.info("planning_status api response", {
        projectId,
        isActive: response?.is_active,
        pmStepStatus: response?.pm_step_status,
        runStatus: response?.run_status,
        pipelineRunStatus: response?.pipeline_run_status,
      });
      return response;
    },

    async waitForAutoRun(projectId: string, entryId: string): Promise<{ status: string }> {
      const response = await apiFetch(
        opts,
        "POST",
        `/projects/${encodeURIComponent(projectId)}/auto-runs/${encodeURIComponent(entryId)}/wait`,
        undefined,
        { jsonContentType: true }
      );
      if (!response || typeof response !== "object") return { status: "not_scheduled" };
      const status = (response as Record<string, unknown>).status;
      return { status: typeof status === "string" ? status : "not_scheduled" };
    },

    async retryPlanning(
      projectId: string,
      sessionId?: string,
      action: { phase: "auto" | "first_page"; label: string } = { phase: "auto", label: "Retry" },
    ): Promise<string> {
      const path = `/projects/${encodeURIComponent(projectId)}/action-bar-invocations`;
      const body = {
        entry_id: null,
        phase: action.phase,
        button_key: "continue",
        session_id: sessionId ?? null,
        invocation_id: randomUUID(),
        displayed_label: action.label,
      };
      const registration = await post(path, body).catch((error) => {
        if (!(error instanceof TypeError)) throw error;
        return post(path, body);
      }) as { id?: string; planning_run_id?: string; session_id?: string | null } | null;
      if (!registration?.id || !registration.planning_run_id) {
        throw new Error("8080.ai did not return a planning invocation and run ID.");
      }

      await post("/chat/resume-design", {
        project_id: projectId,
        phase: action.phase,
        session_id: registration.session_id === undefined ? sessionId ?? null : registration.session_id,
        planning_action_invocation_id: registration.id,
      });
      return registration.planning_run_id;
    },

    // Resume the design pipeline after user review gate
    // POST /chat/resume-design with { project_id, phase }
    async resumeDesign(projectId: string): Promise<void> {
      const path = `/chat/resume-design`;
      const body = {
        project_id: projectId,
        // phase,
      };
      log.info("resume_design api request", { projectId, path, body });
      const response = await post(path, body);
      log.info("resume_design api response", { projectId, path, response });
    },

    async getDesignPages(projectId: string): Promise<unknown> {
      return get(`/projects/${projectId}/design-pages`);
    },

    async preparePlanningTaskPreview(projectId: string, entryId: string, buttonKey = "start"): Promise<void> {
      await post(`/projects/${encodeURIComponent(projectId)}/planning-task-preview`, {
        entry_id: entryId,
        phase: "agent_suggestion",
        button_key: buttonKey,
        session_id: null,
      });
    },

    async getTasks(projectId: string): Promise<unknown> {
      const data = await get(`/projects/${projectId}/tasks`);
      log.info("project_tasks api response summary", { projectId, summary: debugResponseSummary("tasks", data) });
      log.info("project_tasks api response", {
        projectId,
        count: Array.isArray(data) ? data.length : 0,
        latestFive: Array.isArray(data)
          ? data.slice(0, 5).map((task: Record<string, unknown>) => ({
            title: task.title,
            status: task.status,
            priority: task.priority,
            task_number: task.task_number,
          }))
          : [],
      });
      return data;
    },

    async getArchitecture(projectId: string): Promise<unknown> {
      const data = await get(`/projects/${projectId}/architecture`);
      log.info("start_building readiness architecture", { projectId, summary: debugResponseSummary("architecture", data) });
      return data;
    },

    async getChatMessages(projectId: string): Promise<ChatMessage[]> {
      const path = "/chat/messages";
      const data = await get(path);
      const messages = extractChatMessages(data);
      const projectMessages = messages.filter((message) => message.project_id === projectId);
      const hasReviewBuildSystemMessage = projectMessages.some((message) =>
        isReviewBuildSystemMessage(projectId, message)
      );
      log.info("chat_messages api response", {
        projectId,
        path,
        summary: debugResponseSummary("chatMessages", data),
        messagesCount: messages.length,
        projectMessagesCount: projectMessages.length,
        hasReviewBuildSystemMessage,
      });
      return messages;
    },

    async getProjectChatMessages(projectId: string, chatSessionId: string): Promise<ChatMessage[]> {
      const query = new URLSearchParams({
        limit: "100",
        offset: "0",
        project_id: projectId,
        session_id: chatSessionId,
      });
      const path = `/chat/messages?${query.toString()}`;
      const data = await get(path);
      const messages = extractChatMessages(data).filter((message) => {
        return !message.project_id || message.project_id === projectId;
      });
      log.info("project_chat_messages api response", {
        projectId,
        chatSessionId,
        path,
        summary: debugResponseSummary("projectChatMessages", data),
        messagesCount: messages.length,
      });
      return messages;
    },

    async hasReviewBuildSystemMessage(projectId: string): Promise<boolean> {
      const messages = await this.getChatMessages(projectId);
      return messages.some((message) => isReviewBuildSystemMessage(projectId, message));
    },

    async getAgentLogs(projectId: string): Promise<AgentLog[]> {
      const path = `/projects/${projectId}/agent-logs`;
      log.info("agent_logs api request", { projectId, path });
      const logs = await get(path) as AgentLog[];
      log.info("agent_logs api response", {
        projectId,
        path,
        count: Array.isArray(logs) ? logs.length : 0,
        latestFive: Array.isArray(logs) ? summarizeAgentLogs(logs) : [],
      });
      return logs;
    },

    async hasLatestCompletedAgentLog(projectId: string): Promise<boolean> {
      const logs = await this.getAgentLogs(projectId).catch(() => []);
      const latest = [...logs].sort((a, b) => {
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
      })[0];

      const isCompleted = isCompletedAgentLog(latest);

      log.info("agent_logs latest action check", {
        projectId,
        logsCount: logs.length,
        latestAction: latest?.action,
        latestAgentType: latest?.agent_type,
        latestSummary: latest?.summary,
        latestCreatedAt: latest?.created_at,
        isCompleted,
        latestFive: summarizeAgentLogs(logs),
      });

      return isCompleted;
    },

    // 8080.ai uses /projects/{id}/build (no slash) to start/continue building
    async startBuilding(projectId: string, activeModel: string, phaseId?: string): Promise<void> {
      const path = `/projects/${projectId}/build`;
      const body = {
        default_model: activeModel || "super_large",
        force_execution_task_ids: [],
        phase_id: phaseId ?? null,
      };
      log.info("start_building build api request", { projectId, path, activeModel, phaseId, body });
      const response = await post(path, body);
      log.info("start_building build api response", { projectId, path, response });
    },

    // Create or get a public design share link for a project
    async createDesignShare(projectId: string): Promise<{ share_id: string; is_public: boolean; share_url?: string;[key: string]: unknown }> {
      const res = await post(`/projects/${projectId}/design-share`) as Record<string, unknown>;
      log.info("design-share response ", res);
      return res as { share_id: string; is_public: boolean; share_url?: string;[key: string]: unknown };
    },

    // Send follow-up message to AI and stream the response
    async streamSendMessage(
      projectId:  string,
      content: string,
      onToken: (text: string) => void,
      options?: {
        model?: string;
        mediaUrls?: string[];
        onSuggestedAgents?: (agents: string[], projectId: string, messageId: string) => void;
        onRaw?: (raw: string) => void;
      }
    ): Promise<{ suggestedAgents?: string[]; messageId?: string }> {
      const url = `${opts.apiBaseUrl.replace(/\/$/, "")}/chat/messages/ai/stream`;
      log.info("POST streamSendMessage", { url });
      // let modelToSend = options?.model;
      // if (modelToSend === "large" || modelToSend === "super_large") {
      //   modelToSend = undefined;
      // }

      const body = {
        project_id: projectId,
        content: content,
        model: "gpt-4o",
        media_urls: options?.mediaUrls ?? [],
        plan_auto: false,
      };
      log.info("streamSendMessage request body", body);

      const res = await fetchWithAuth(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
      });

      log.info("streamSendMessage response", { status: res.status, statusText: res.statusText });

      if (res.status === 401) throw new AuthError();
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const errBody = await res.text();
          log.info("streamSendMessage error body", errBody);
          msg += `: ${errBody}`;
        } catch { }
        throw new ApiError(res.status, msg);
      }

      if (!res.body) throw new Error("No response body in stream");

      const suggestedAgents: string[] = [];
      let lastMessageId = "";
      let accumulatedText = "";

      return new Promise((resolve, reject) => {
        let isDone = false;

        const parser = createParser({
          onEvent: (event) => {
            if (options?.onRaw) options?.onRaw(event.data);
            if (event.data === "[DONE]") {
              log.info("SSE stream received [DONE]");
              if (!isDone) {
                isDone = true;
                resolve({ suggestedAgents: suggestedAgents.length > 0 ? suggestedAgents : undefined, messageId: lastMessageId });
              }
              return;
            }

            try {
              const data = JSON.parse(event.data);
              const token = data.content || data.text || (typeof data === 'string' ? data : null);
              if (token && (data.type === "token" || !data.type)) {
                accumulatedText += token;
                onToken(token);
              } else if (data.type === "error") {
                const errorMsg = data.message || data.content || JSON.stringify(data);
                log.info("SSE error event", errorMsg);
                if (!isDone) {
                  isDone = true;
                  reject(new Error(errorMsg));
                }
                return;
              } else if (data.type === "already_has_assistant") {
                log.info("already_has_assistant - AI is already processing.");
              }

              const agents = data.agents || data.suggested_agents || data.suggestedAgents || data.pending_suggested_agents;
              if ((data.type === "suggested_agents" || data.type === "agents") && agents) {
                let agentList: string[] = [];
                if (Array.isArray(agents)) agentList = agents;
                else if (typeof agents === "object" && agents !== null) {
                  for (const [key, value] of Object.entries(agents)) {
                    if (typeof value === "string") agentList.push(value);
                    else if (value === true) agentList.push(key);
                  }
                }

                if (agentList.length > 0) {
                  const msgId = data.message_id || data.messageId || "";
                  suggestedAgents.push(...agentList);
                  lastMessageId = msgId;
                  options?.onSuggestedAgents?.(agentList, projectId, msgId);
                }
              }

              if (data.type === "message_done" || data.type === "stop" || data.type === "done") {
                if (data.ai_message_id) lastMessageId = data.ai_message_id;
                log.info("SSE stream reached", data.type);
              }
            } catch (err) {
              log.info("Failed to parse SSE event data", event.data, err);
            }
          }
        });

        const reader = res.body!.getReader();
        const decoder = new TextDecoder("utf-8");

        async function pump() {
          try {
            const { done, value } = await reader.read();
            if (done) {
              log.info("SSE stream reader done");
              if (!isDone) {
                isDone = true;
                resolve({ suggestedAgents: suggestedAgents.length > 0 ? suggestedAgents : undefined, messageId: lastMessageId });
              }
              return;
            }
            if (value) {
              const chunk = decoder.decode(value, { stream: true });
              parser.feed(chunk);
            }
            if (!isDone) pump();
          } catch (err) {
            log.info("SSE pump error", err);
            reject(err);
          }
        }
        pump();
      });
    },

    // Trigger specific agents for a project (used when user clicks agent suggestion button)
    async triggerAgents(projectId: string, agents: string[], messageId: string, model?: string): Promise<void> {
      const body = {
        project_id: projectId,
        agents,
        message_id: messageId,
        // model: model ?? "super_large",
      };
      log.info("trigger_agents api request", { path: "/chat/trigger-agents", body });
      const response = await post("/chat/trigger-agents", body);
      log.info("trigger_agents api response", { projectId, agents, response });
    },

    // Stream events for a specific project
    async streamProjectEvents(
      projectId: string,
      callbacks: {
        onAgentLog?: (log: any) => void;
        onChatMessage?: (msg: any) => void;
        onSrdChunk?: (chunk: any) => void;
        onAiOverview?: (msg: any) => void;
        onPlanningComplete?: (data: { status: string; triggered_by?: string }) => void;
        onSuggestedAgents?: (suggestion: PendingSuggestion) => void;
        onRaw?: (raw: string) => void;
        idleTimeoutMs?: number;
        maxTimeoutMs?: number;
        progressTimeoutMs?: number;
        signal?: AbortSignal;
      }
    ): Promise<void> {
      const controller = new AbortController();
      let externalAbort = false;
      if (callbacks.signal) {
        callbacks.signal.addEventListener("abort", () => {
          externalAbort = true;
          log.info("streamProjectEvents received external abort signal", { projectId });
          controller.abort();
        });
      }
      const url = `${opts.apiBaseUrl.replace(/\/$/, "")}/projects/${projectId}/events`;
      log.info("project_events api request", {
        projectId,
        url,
        method: "GET",
        accept: "text/event-stream",
        idleTimeoutMs: callbacks.idleTimeoutMs,
        progressTimeoutMs: callbacks.progressTimeoutMs,
        maxTimeoutMs: callbacks.maxTimeoutMs,
      });
      const res = await fetchWithAuth(url, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
        },
        signal: controller.signal,
      });
      log.info("project_events api response", {
        projectId,
        url,
        status: res.status,
        statusText: res.statusText,
      });

      if (res.status === 401) throw new AuthError();
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          msg += `: ${await res.text()}`;
        } catch { }
        throw new ApiError(res.status, msg);
      }

      if (!res.body) throw new Error("No response body");

      const body = res.body;
      let planningComplete = false;
      const parser = createParser({
        onEvent: (event) => {
          if (callbacks.onRaw) callbacks.onRaw(event.data);
          try {
            const data = JSON.parse(event.data);
            const pauseStatus = getPauseForReviewStatus(data);
            const isProgressEvent =
              data.type === "agent_log" ||
              data.type === "chat_message" ||
              data.type === "srd_stream_chunk" ||
              data.type === "ai_overview_text" ||
              data.type === "planning_complete" ||
              Boolean(pauseStatus);
            if (isProgressEvent) {
              lastProgressAt = Date.now();
            }
            const suggestion = extractEventSuggestion(data);
            if (suggestion.agents.length > 0) {
              lastProgressAt = Date.now();
              callbacks.onSuggestedAgents?.(suggestion);
            }
            if (data.type === "agent_log" && callbacks.onAgentLog) {
              callbacks.onAgentLog(data);
            } else if (data.type === "chat_message" && callbacks.onChatMessage) {
              callbacks.onChatMessage(data);
            } else if (data.type === "srd_stream_chunk" && callbacks.onSrdChunk) {
              callbacks.onSrdChunk(data);
            } else if (data.type === "ai_overview_text" && callbacks.onAiOverview) {
              callbacks.onAiOverview(data);
            } else if (data.type === "planning_complete") {
              planningComplete = true;
              callbacks.onPlanningComplete?.(pauseStatus ?? {
                status: String(data.status ?? "complete"),
                triggered_by: typeof data.triggered_by === "string" ? data.triggered_by : undefined,
              });
            }

            if (pauseStatus && data.type !== "planning_complete") {
              planningComplete = true;
              callbacks.onPlanningComplete?.(pauseStatus);
            }
          } catch (e) {
            // ignore
          }
        }
      });

      const reader = body.getReader();
      const decoder = new TextDecoder("utf-8");
      const idleTimeoutMs = callbacks.idleTimeoutMs ?? 120_000;
      const progressTimeoutMs = callbacks.progressTimeoutMs ?? 90_000;
      let lastProgressAt = Date.now();
      let maxTimedOut = false;
      let progressTimedOut = false;
      const maxTimeout = callbacks.maxTimeoutMs
        ? setTimeout(() => {
          maxTimedOut = true;
          log.info("streamProjectEvents max timeout reached", {
            projectId,
            maxTimeoutMs: callbacks.maxTimeoutMs,
          });
          reader.cancel().catch(() => { });
          controller.abort();
        }, callbacks.maxTimeoutMs)
        : undefined;

      const readWithIdleTimeout = () => {
        let timeout: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
          timeout = setTimeout(() => {
            reader.cancel().catch(() => { });
            controller.abort();
            resolve({ done: true, value: undefined });
          }, idleTimeoutMs);
        });

        return Promise.race([reader.read(), timeoutPromise]).finally(() => {
          if (timeout) clearTimeout(timeout);
        });
      };

      try {
        while (true) {
          const { done, value } = await readWithIdleTimeout();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
          if (planningComplete) {
            reader.cancel().catch(() => { });
            break;
          }
          if (Date.now() - lastProgressAt > progressTimeoutMs) {
            progressTimedOut = true;
            log.info("streamProjectEvents progress timeout reached", {
              projectId,
              progressTimeoutMs,
            });
            reader.cancel().catch(() => { });
            controller.abort();
            break;
          }
        }
      } catch (err) {
        if (maxTimedOut) {
          log.info("Stream stopped after max timeout", { projectId });
        } else if (progressTimedOut) {
          log.info("Stream stopped after progress timeout", { projectId });
        } else if (externalAbort) {
          log.info("Stream stopped after external abort", { projectId });
        } else {
          log.info("Stream error", err);
        }
      } finally {
        if (maxTimeout) clearTimeout(maxTimeout);
        log.info("project_events stream finished", {
          projectId,
          maxTimedOut,
          progressTimedOut,
          planningComplete,
        });
      }
    },

    // Upload files to 8080.ai and return their remote URLs
    async uploadMedia(filePaths: string[], projectId: string = "default"): Promise<string[]> {
      const { readFileSync } = await import("node:fs");
      const { basename } = await import("node:path");
      const { Blob } = await import("node:buffer");

      const formData = new FormData();
      for (const filePath of filePaths) {
        try {
          const buffer = readFileSync(filePath);
          const name = basename(filePath);
          // Simple mime type detection based on extension
          const ext = name.split('.').pop()?.toLowerCase();
          const type = ext === 'png' ? 'image/png' :
            ext === 'gif' ? 'image/gif' :
              ext === 'webp' ? 'image/webp' :
                ext === 'pdf' ? 'application/pdf' :
                  ext === 'txt' ? 'text/plain' :
                    'image/jpeg';

          const blob = new Blob([buffer], { type });
          formData.append("files", blob, name);
        } catch (err) {
          log.info("Failed to read file", filePath, err);
        }
      }
      formData.append("project_id", projectId);

      const url = `${opts.apiBaseUrl.replace(/\/$/, "")}/chat/media/upload`;
      const res = await fetchWithAuth(url, {
        method: "POST",
        headers: {},
        body: formData,
      });

      if (res.status === 401) throw new AuthError();
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          msg += `: ${await res.text()}`;
        } catch { }
        throw new ApiError(res.status, `Upload failed: ${msg}`);
      }

      const data = await res.json() as { urls: string[] };
      return data.urls;
    },
  };
}
