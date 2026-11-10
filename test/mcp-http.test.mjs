import test from "node:test";
import assert from "node:assert/strict";
import { handleMcpHttpRequest, MIZAN_MCP_TOOL_NAMES } from "../src/mcp-http.ts";

const dispatch = async (tool, args) => ({ tool, args, ok: true });
const makeRequest = (body, token = "test-secret") => new Request("https://mizan.example/api/mcp", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(body)
});

test("MCP endpoint refuses requests when its token is not configured", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }), undefined, dispatch);
  assert.equal(response.status, 503);
});

test("MCP endpoint enforces bearer authentication", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, "wrong"), "test-secret", dispatch);
  assert.equal(response.status, 401);
});

test("MCP initialize advertises the Mizan Coding bridge", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-03-26" } }), "test-secret", dispatch);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.result.serverInfo.name, "mizan-coding-mcp");
  assert.equal(payload.result.protocolVersion, "2025-03-26");
});

test("tools/list exposes the Mizan agent bridge and workspace tools", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }), "test-secret", dispatch);
  const payload = await response.json();
  assert.equal(payload.result.tools.length, 10);
  assert.ok(MIZAN_MCP_TOOL_NAMES.includes("mizan_agent_prompt"));
  assert.ok(MIZAN_MCP_TOOL_NAMES.includes("mizan_workspace_write"));
});

test("tools/call dispatches validated Mizan tool names", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mizan_agent_prompt", arguments: { text: "Inspect the repository" } } }), "test-secret", dispatch);
  const payload = await response.json();
  assert.equal(payload.result.isError, false);
  assert.match(payload.result.content[0].text, /mizan_agent_prompt/);
});

test("tools/call rejects unknown tool names", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_anything", arguments: {} } }), "test-secret", dispatch);
  const payload = await response.json();
  assert.equal(payload.error.code, -32602);
});

test("MCP initialized notification receives an empty accepted response", async () => {
  const response = await handleMcpHttpRequest(makeRequest({ jsonrpc: "2.0", method: "notifications/initialized" }), "test-secret", dispatch);
  assert.equal(response.status, 202);
});
