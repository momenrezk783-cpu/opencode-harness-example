import type { OperationalToolsEnv } from "./github-tools";

declare global {
  interface Env extends OperationalToolsEnv {
    CODING_AGENT_AUTH_TOKEN?: string;
    MIZAN_MCP_AUTH_TOKEN?: string;
    MIZAN_VOICE_AGENT?: Fetcher;
    MIZAN_VOICE_AGENT_URL?: string;
  }
}

export {};
