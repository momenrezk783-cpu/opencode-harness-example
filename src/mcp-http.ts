type JsonRecord = Record<string, unknown>;

type McpDispatch = (tool: string, args: JsonRecord) => Promise<unknown>;

const TOOL_DEFINITIONS = [
  { name: "mizan_sessions_list", description: "List sessions in the selected Mizan Coding Cloudflare agent workspace.", inputSchema: { type: "object", properties: { agentId: { type: "string", description: "Optional Durable Object agent ID; defaults to mizan-mcp." } } } },
  { name: "mizan_session_create", description: "Create a new coding session in the selected Mizan Coding Cloudflare agent workspace.", inputSchema: { type: "object", properties: { agentId: { type: "string", description: "Optional Durable Object agent ID; defaults to mizan-mcp." } } } },
  { name: "mizan_agent_prompt", description: "Send a task to the real Mizan Coding build agent on Cloudflare. The agent can use its existing Workspace, GitHub, Cloudflare, diagnostics, subagent, and optional Linux Sandbox tools. Mutating operations remain subject to Mizan Safe Frame confirmation.", inputSchema: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 16000 }, sessionId: { type: "string" }, agentId: { type: "string", description: "Optional Durable Object agent ID; defaults to mizan-mcp." } }, required: ["text"] } },
  { name: "mizan_session_abort", description: "Abort the running operation in a Mizan Coding session.", inputSchema: { type: "object", properties: { sessionId: { type: "string" }, agentId: { type: "string" } }, required: ["sessionId"] } },
  { name: "mizan_workspace_list", description: "List files and directories in the selected Mizan Coding Cloudflare workspace.", inputSchema: { type: "object", properties: { path: { type: "string", description: "Workspace path; defaults to /workspace." }, agentId: { type: "string" } } } },
  { name: "mizan_workspace_read", description: "Read a UTF-8 text file from the selected Mizan Coding Cloudflare workspace (maximum 256 KiB).", inputSchema: { type: "object", properties: { path: { type: "string" }, agentId: { type: "string" } }, required: ["path"] } },
  { name: "mizan_workspace_write", description: "Write a UTF-8 text file in the selected Mizan Coding Cloudflare workspace. Requires confirmed=true as an explicit Safe Frame approval.", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string", maxLength: 1048576 }, confirmed: { type: "boolean", description: "Must be true after explicit user approval." }, agentId: { type: "string" } }, required: ["path", "content", "confirmed"] } },
  { name: "mizan_diagnostics", description: "Run Mizan Coding diagnostics and return runtime, tool, latency, configuration, and integration health information.", inputSchema: { type: "object", properties: { probeVoice: { type: "boolean" }, agentId: { type: "string" } } } },
  { name: "mizan_remote_mcp_list", description: "List external Remote MCP servers configured in the selected Mizan Coding workspace.", inputSchema: { type: "object", properties: { agentId: { type: "string" } } } },
  { name: "mizan_remote_mcp_probe", description: "Probe one configured external Remote MCP server, or all enabled servers.", inputSchema: { type: "object", properties: { name: { type: "string" }, agentId: { type: "string" } } } }
] as const;

function jsonRpc(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "MCP-Protocol-Version": "2025-03-26" } });
}

function jsonRpcError(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status });
}

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

export async function handleMcpHttpRequest(request: Request, expectedToken: string | undefined, dispatch: McpDispatch): Promise<Response> {
  if (!expectedToken?.trim()) {
    return Response.json({ error: "MCP endpoint is not configured: MIZAN_MCP_AUTH_TOKEN is missing." }, { status: 503 });
  }
  if (request.headers.get("Authorization") !== `Bearer ${expectedToken.trim()}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  if (request.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  if (request.method === "DELETE") return new Response(null, { status: 200 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, GET, DELETE" } });

  const body = asRecord(await request.json().catch(() => null));
  const id = body.id;
  const method = body.method;
  const params = asRecord(body.params);
  if (body.jsonrpc !== "2.0" || typeof method !== "string") return jsonRpcError(id, -32600, "Invalid JSON-RPC request", 400);
  if (method === "notifications/initialized" || method.startsWith("notifications/")) return new Response(null, { status: 202 });
  if (method === "initialize") {
    const requestedVersion = params.protocolVersion;
    return jsonRpc(id, {
      protocolVersion: typeof requestedVersion === "string" ? requestedVersion : "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "mizan-coding-mcp", version: "1.0.0" },
      instructions: "Secure bridge to the user's Mizan Coding Agent running on Cloudflare. Use mizan_agent_prompt to delegate coding and Cloudflare operations to the real agent."
    });
  }
  if (method === "ping") return jsonRpc(id, {});
  if (method === "tools/list") return jsonRpc(id, { tools: TOOL_DEFINITIONS });
  if (method === "tools/call") {
    const name = params.name;
    if (typeof name !== "string" || !TOOL_DEFINITIONS.some((tool) => tool.name === name)) return jsonRpcError(id, -32602, `Unknown MCP tool: ${String(name ?? "(missing)")}`);
    try {
      const result = await dispatch(name, asRecord(params.arguments));
      return jsonRpc(id, { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }], isError: false });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return jsonRpc(id, { content: [{ type: "text", text: message }], isError: true });
    }
  }
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export const MIZAN_MCP_TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.name);
