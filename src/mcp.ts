import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

// One durable workspace for this token's clients. OpenCode session IDs are
// persistent application state, independent of MCP transport sessions.
const MCP_AGENT_NAME = "mcp";

export async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
  const expected = env.MCP_AUTH_TOKEN;
  const supplied = request.headers.get("Authorization");
  // Hash both values before comparing to avoid a token-prefix timing leak.
  const digest = async (value: string) => new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  );
  const [actualHash, expectedHash] = await Promise.all([
    digest(supplied ?? ""), digest(`Bearer ${expected ?? ""}`)
  ]);
  let difference = 0;
  for (let i = 0; i < actualHash.length; i++) difference |= actualHash[i]! ^ expectedHash[i]!;
  if (!expected || difference !== 0) {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="mcp"' }
    });
  }
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return new Response("Forbidden origin", { status: 403 });
  }

  // Stateless Streamable HTTP does not offer a standalone SSE stream or
  // transport sessions to delete. 405 is the protocol-defined response.
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }

  const agent = env.OpenCodeAgent.get(env.OpenCodeAgent.idFromName(MCP_AGENT_NAME));
  const server = new McpServer({ name: "opencode", version: "1.0.0" });
  const sessionId = z.string().min(1).max(128);
  const toolResult = async (run: () => Promise<unknown>) => {
    try {
      const result = await run();
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }]
      };
    }
  };
  server.registerTool("run_opencode_task", {
    description: "Run an OpenCode task and wait for its final output. Omit sessionId to create a session; reuse the returned sessionId for follow-ups.",
    inputSchema: { prompt: z.string().trim().min(1).max(100_000), sessionId: sessionId.optional() }
  }, ({ prompt, sessionId }) => toolResult(() => agent.runMcpTask(prompt, sessionId)).then((result) => {
    if (result.isError) return result;
    const value = JSON.parse(result.content[0]!.text) as { status: string };
    return { ...result, isError: value.status !== "done" };
  }));
  server.registerTool("get_opencode_session_status", {
    description: "Get an OpenCode session's busy state, pending operations, and full message history.",
    inputSchema: { sessionId },
    annotations: { readOnlyHint: true }
  }, ({ sessionId }) => toolResult(() => agent.getMcpSessionStatus(sessionId)));

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    // JSON responses are fully produced before handleRequest resolves.
    await server.close();
  }
}
