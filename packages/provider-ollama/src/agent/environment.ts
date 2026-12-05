import {
  DEFAULT_OLLAMA_CONTEXT_WINDOW,
  ollamaBaseUrl,
  ollamaContextWindow,
  type OllamaSettings,
} from "../settings.ts";

/** The driver passes its settings to the agent process in these variables. */
const OLLAMA_AGENT_ENV = {
  baseUrl: "T3_OLLAMA_URL",
  contextWindow: "T3_OLLAMA_CONTEXT_WINDOW",
  sessionDirectory: "T3_OLLAMA_SESSION_DIR",
} as const;

export interface OllamaAgentConfig {
  readonly baseUrl: string;
  readonly contextWindow: number;
  readonly sessionDirectory: string | undefined;
}

export const ollamaAgentEnvironment = (
  settings: Pick<OllamaSettings, "baseUrl" | "contextWindow">,
  sessionDirectory: string,
): Record<string, string> => ({
  [OLLAMA_AGENT_ENV.baseUrl]: ollamaBaseUrl(settings),
  [OLLAMA_AGENT_ENV.contextWindow]: String(ollamaContextWindow(settings)),
  [OLLAMA_AGENT_ENV.sessionDirectory]: sessionDirectory,
});

export const readOllamaAgentConfig = (env: NodeJS.ProcessEnv): OllamaAgentConfig => {
  const contextWindow = Number(env[OLLAMA_AGENT_ENV.contextWindow]);
  return {
    baseUrl: ollamaBaseUrl({ baseUrl: env[OLLAMA_AGENT_ENV.baseUrl] ?? "" }),
    contextWindow:
      Number.isInteger(contextWindow) && contextWindow > 0
        ? contextWindow
        : DEFAULT_OLLAMA_CONTEXT_WINDOW,
    sessionDirectory: env[OLLAMA_AGENT_ENV.sessionDirectory] || undefined,
  };
};
