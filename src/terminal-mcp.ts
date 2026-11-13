import type { OpenCodeWorkerd } from "@opencode/sdk/workerd";

/** The server runs on the user's machine; Workers connect to its HTTPS URL. */
export function terminalMcpConfig(env: Pick<Env, "MIZAN_MCP_URL" | "MIZAN_MCP_AUTH_TOKEN">): OpenCodeWorkerd.Configuration {
  if (!env.MIZAN_MCP_URL) return {};
  const url = new URL(env.MIZAN_MCP_URL);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("MIZAN_MCP_URL must be an HTTPS URL without embedded credentials");
  }
  if (!env.MIZAN_MCP_AUTH_TOKEN) {
    throw new Error("MIZAN_MCP_AUTH_TOKEN is required when MIZAN_MCP_URL is set");
  }
  return {
    mcp: {
      servers: {
        mizan_terminal: {
          type: "remote",
          url: url.href,
          oauth: false,
          codemode: false,
          headers: { Authorization: `Bearer ${env.MIZAN_MCP_AUTH_TOKEN}` }
        }
      }
    }
  };
}
