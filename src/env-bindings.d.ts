import type { OperationalToolsEnv } from "./github-tools";

declare global {
  interface Env extends OperationalToolsEnv {
    CODING_AGENT_AUTH_TOKEN?: string;
  }
}

export {};
