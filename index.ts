import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { create8080Command } from "./src/command.ts";
import { createStartProjectTool } from "./src/start-project-tool.ts";
import { createProjectStatusTool } from "./src/project-status-tool.ts";
import { createCreditsTool } from "./src/credits-tool.ts";
import { createReviewProjectTool } from "./src/review-project-tool.ts";
import { createContinueProjectTool } from "./src/continue-project-tool.ts";
import { createSendMessageTool } from "./src/send-message-tool.ts";
import { createTriggerAgentsTool } from "./src/trigger-agents-tool.ts";
import { createLoginTool } from "./src/login-tool.ts";
import { createListProjectsTool } from "./src/list-projects-tool.ts";
import { createSelectProjectTool } from "./src/select-project-tool.ts";
import { createTaskListTool } from "./src/task-list-tool.ts";
import { createSelectButtonTool } from "./src/select-button-tool.ts";
import { generateSessionId } from "./src/command.ts";
import { registerExactResponseHooks } from "./src/exact-response-hooks.ts";
import { configureLogger, log } from "./logger.ts";
type PluginConfig = {
  siteUrl?: string;
  apiBaseUrl?: string;
  pollingTimeoutMs?: number;
};

const DEFAULT_SITE_URL = "https://8080.ai/";
const DEFAULT_API_BASE_URL = "https://api.8080.ai/api/v1";

function resolveStringConfig(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed || fallback;
}

export default definePluginEntry({
  id: "8080ai",
  name: "8080.ai",
  description: "Integrates the 8080.ai AI software development platform into OpenClaw.",

  register(api) {
    configureLogger(api.logger);
    log.info("🚀 [LOCAL DEV] Registering plugin from LOCAL source", { pluginId: api.pluginId });
    const config = (api.pluginConfig ?? {}) as PluginConfig;
    const siteUrl = resolveStringConfig(config.siteUrl, DEFAULT_SITE_URL).replace(/\/$/, "");
    const apiBaseUrl = resolveStringConfig(config.apiBaseUrl, DEFAULT_API_BASE_URL).replace(/\/$/, "");
    // Temporary diagnostic for local Retry testing.
    log.info("[local connection] configured endpoints", {
      siteOrigin: URL.canParse(siteUrl) ? new URL(siteUrl).origin : undefined,
      apiOrigin: URL.canParse(apiBaseUrl) ? new URL(apiBaseUrl).origin : undefined,
    });
    const pollingTimeoutMs = config.pollingTimeoutMs ?? 600_000;

    const stateDir = () => api.runtime.state.resolveStateDir();
    const sessionId = generateSessionId();
    registerExactResponseHooks(api);

    // -----------------------------------------------------------------------
    // 1. Slash command — /ai8080 login | set api-key | credits | status | review | continue
    //    Kept as a manual fallback for when the LLM should not be involved
    //    (auth flows in particular).
    // -----------------------------------------------------------------------
    const command = create8080Command(
      api as Parameters<typeof create8080Command>[0],
      { siteUrl, apiBaseUrl, sessionId }
    );
    api.registerCommand(command);
    api.on("before_dispatch", async (event) => {
      const message = (event.body || event.content).trim();
      if (!/^(?:please\s+)?(?:log\s?in|sign\s?in)\s+(?:to\s+)?8080\.?ai[.!?]*$/i.test(message)) {
        return;
      }
      const { text } = await command.handler({ args: "login" });
      return { handled: true, text };
    }, { registrationId: "8080ai.login-fast-path" });

    // -----------------------------------------------------------------------
    // 2. AI Tools — invoked by the LLM from natural-language prompts.
    //    Each factory captures stateDir/apiBaseUrl in a closure.
    // -----------------------------------------------------------------------
    // -----------------------------------------------------------------------
    // Third-party plugins cannot call the privileged `chat.inject` Gateway
    // method. Keep this as a normal tool result so OpenClaw writes an assistant
    // message; registerExactResponseHooks then replaces that message with the
    // exact 8080.ai response and preserves its interactive presentation.
    api.registerTool(
      createStartProjectTool({ stateDir, apiBaseUrl, pollingTimeoutMs, sessionId })
    );
    api.registerTool(createLoginTool({ stateDir, siteUrl, apiBaseUrl }));
    api.registerTool(createProjectStatusTool({ stateDir, apiBaseUrl, sessionId }));
    api.registerTool(createCreditsTool({ stateDir, apiBaseUrl }));
    api.registerTool(createReviewProjectTool({ stateDir, siteUrl, apiBaseUrl, sessionId }));
    api.registerTool(createContinueProjectTool({ stateDir, apiBaseUrl, sessionId }));
    api.registerTool(createSendMessageTool({ stateDir, siteUrl, apiBaseUrl, sessionId }));
    api.registerTool(createTriggerAgentsTool({ stateDir, apiBaseUrl, sessionId }));
    api.registerTool(createListProjectsTool({ stateDir, apiBaseUrl }));
    api.registerTool(createSelectProjectTool({ stateDir, apiBaseUrl, sessionId }));
    api.registerTool(createSelectButtonTool({ stateDir, siteUrl, apiBaseUrl, sessionId }));
    api.registerTool(createTaskListTool({ stateDir, apiBaseUrl, sessionId }));
  },
});
