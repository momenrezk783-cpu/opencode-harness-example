#!/usr/bin/env node
/**
 * Terminal CLI Client for `opencode-harness-example` on Cloudflare Workers
 * Worker URL: https://opencode-harness-example.momenrezk783.workers.dev
 *
 * Works on Node.js v18+. Uses the global WebSocket when available (Node 21+),
 * otherwise falls back to the `ws` package.
 *
 * Usage:
 *   export CODING_AGENT_AUTH_TOKEN="your_secret_token"
 *   node opencode-cli.mjs                        # Interactive agent chat + slash commands
 *   node opencode-cli.mjs --prompt "Hello"       # Single-shot agent prompt
 *   node opencode-cli.mjs --exec "git status"    # Run a Linux command directly in MizanDevSandbox
 */

import readline from "node:readline";
import process from "node:process";

const WebSocketImpl =
  globalThis.WebSocket ?? (await import("ws")).default;

const DEFAULT_WORKER_URL = "https://opencode-harness-example.momenrezk783.workers.dev";
const WORKER_URL = (process.env.OPENCODE_WORKER_URL || DEFAULT_WORKER_URL).replace(/\/$/, "");
const AUTH_TOKEN = (process.env.CODING_AGENT_AUTH_TOKEN || "").trim();
const AGENT_INSTANCE = process.env.OPENCODE_AGENT_ID || "default";
const SANDBOX_ID = process.env.OPENCODE_SANDBOX_ID || "cli-default";

// ANSI styling helpers
const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
};

function parseArgs(argv) {
  const args = { mode: "interactive", prompt: null, exec: null, cwd: "/workspace", session: "" };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--prompt" || a === "-p") {
      args.mode = "prompt";
      args.prompt = argv[++i];
    } else if (a === "--exec" || a === "-e") {
      args.mode = "exec";
      args.exec = argv[++i];
    } else if (a === "--cwd") {
      args.cwd = argv[++i] || "/workspace";
    } else if (a === "--session" || a === "-s") {
      args.session = argv[++i] || "";
    } else if (a === "--help" || a === "-h") {
      args.mode = "help";
    }
  }
  return args;
}

function buildHeaders(extra = {}) {
  const headers = { "Content-Type": "application/json", ...extra };
  if (AUTH_TOKEN) {
    headers["Authorization"] = `Bearer ${AUTH_TOKEN}`;
    headers["X-Coding-Agent-Token"] = AUTH_TOKEN;
  }
  return headers;
}

async function runSandboxCommand(command, cwd = "/workspace", timeoutSeconds = 120, background = false) {
  console.log(`${c.dim}[MizanDevSandbox] Running in ${cwd}: ${command}${c.reset}`);
  const res = await fetch(`${WORKER_URL}/sandbox/run`, {
    method: "POST",
    headers: buildHeaders(),
    body: JSON.stringify({
      confirmed: true,
      sandboxId: SANDBOX_ID,
      command,
      cwd,
      timeoutSeconds,
      background,
    }),
  });

  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) {
    console.error(`${c.red}Error (${res.status}): ${data.error || JSON.stringify(data)}${c.reset}`);
    process.exitCode = 1;
    return data;
  }

  if (data.stdout) process.stdout.write(data.stdout.endsWith("\n") ? data.stdout : data.stdout + "\n");
  if (data.stderr) process.stderr.write(`${c.yellow}${data.stderr}${c.reset}\n`);
  console.log(
    `${c.dim}[Exit: ${data.exitCode} | Status: ${data.status} | Synced files: ${data.syncedFiles ?? 0}]${c.reset}`
  );
  return data;
}

async function startAgentSession({ singlePrompt = null, initialSession = "" }) {
  // Check auth status first
  const authCheck = await fetch(`${WORKER_URL}/api/auth`, { headers: buildHeaders() })
    .then((r) => r.json())
    .catch(() => null);

  if (authCheck && authCheck.mode === "token" && !authCheck.authenticated) {
    console.error(
      `${c.red}Authentication required! Set CODING_AGENT_AUTH_TOKEN in your environment before running.${c.reset}\n` +
        `Example:\n  export CODING_AGENT_AUTH_TOKEN="your_token_here"`
    );
    process.exit(1);
  }

  const wsProtocol = WORKER_URL.startsWith("https://") ? "wss://" : "ws://";
  const hostAndPath = WORKER_URL.replace(/^https?:\/\//, "");
  const query = initialSession ? `?session=${encodeURIComponent(initialSession)}` : "";
  const wsUrl = `${wsProtocol}${hostAndPath}/agents/open-code-agent/${encodeURIComponent(AGENT_INSTANCE)}${query}`;

  console.log(`${c.cyan}Connecting to OpenCodeAgent (${wsUrl})...${c.reset}`);

  const ws = new WebSocketImpl(wsUrl, { headers: buildHeaders() });

  let currentSession = initialSession;
  const printedIds = new Set();
  let isBusy = false;
  let finished = false;
  let atLineStart = true;
  let streamingMessageId = null;
  let streamedThisRun = false;
  let oneshotOperationId = null;
  let promptVisible = false;

  const rl = singlePrompt
    ? null
    : readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: `${c.green}opencode>${c.reset} `,
      });

  const ensureNewline = () => {
    if (!atLineStart) {
      process.stdout.write("\n");
      atLineStart = true;
    }
  };

  const promptUser = () => {
    if (rl && !isBusy && !promptVisible) {
      ensureNewline();
      promptVisible = true;
      rl.prompt();
    }
  };

  const streamDelta = (messageId, delta) => {
    if (streamingMessageId !== messageId) {
      ensureNewline();
      console.log(`\n${c.bold}ASSISTANT:${c.reset}`);
      streamingMessageId = messageId;
    }
    process.stdout.write(delta);
    atLineStart = false;
    printedIds.add(messageId);
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    ws.close();
    process.exit(0);
  };

  ws.addEventListener("open", () => {
    console.log(`${c.green}Connected to opencode-harness-example!${c.reset}`);
    if (!singlePrompt) {
      console.log(
        `${c.dim}Commands: type any prompt for the agent, or use:\n` +
          `  /sh <cmd>      Run bash command directly in MizanDevSandbox (/sandbox/run)\n` +
          `  /ls [path]     List files in /workspace\n` +
          `  /cat <path>    Read a file from /workspace\n` +
          `  /diag          Fetch agent & voice diagnostics report\n` +
          `  /abort         Abort current agent operation\n` +
          `  /exit          Quit CLI${c.reset}\n`
      );
    }
  });

  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
    } catch {
      return;
    }

    switch (msg.type) {
      case "hello":
        currentSession = msg.session;
        console.log(`${c.dim}[Session: ${currentSession}]${c.reset}`);
        if (singlePrompt) {
          isBusy = true;
          ws.send(JSON.stringify({ id: "oneshot-1", type: "submit", text: singlePrompt }));
        }
        break;

      case "snapshot": {
        isBusy = Boolean(msg.busy);
        const messages = Array.isArray(msg.messages) ? msg.messages : [];
        if (!singlePrompt) {
          for (let i = 0; i < messages.length; i++) {
            const m = messages[i];
            const key = m.id || `index-${i}`;
            if (printedIds.has(key)) continue;
            if (m.type === "assistant" && m.time?.completed === undefined) continue;
            const role = m.type || m.role || "agent";
            const text = extractMessageText(m);
            if (text) {
              ensureNewline();
              console.log(`\n${c.bold}${role.toUpperCase()}:${c.reset}\n${text}`);
              atLineStart = true;
            }
            printedIds.add(key);
          }
        }
        if (!isBusy) promptUser();
        break;
      }

      case "event": {
        const ev = msg.event || {};
        if (ev.type === "run_start") {
          isBusy = true;
          streamedThisRun = false;
          streamingMessageId = null;
        } else if (ev.type === "text_delta") {
          streamDelta(ev.messageId, ev.delta);
          streamedThisRun = true;
        } else if (ev.type === "message_end") {
          if (ev.messageId === streamingMessageId) {
            ensureNewline();
            streamingMessageId = null;
          }
        } else if (ev.type === "tool_start") {
          ensureNewline();
          console.log(`${c.magenta}[Tool Start] ${ev.name || ev.tool || ""}${c.reset}`);
          atLineStart = true;
        } else if (ev.type === "operation_end") {
          if (singlePrompt) {
            if (
              oneshotOperationId &&
              ev.result?.operationId !== oneshotOperationId
            ) {
              break;
            }
            if (!streamedThisRun && ev.result?.text) {
              ensureNewline();
              console.log(ev.result.text);
            }
            finish();
          } else {
            ensureNewline();
            isBusy = false;
            promptUser();
          }
        } else if (ev.type === "run_end") {
          ensureNewline();
          isBusy = false;
          streamingMessageId = null;
          if (singlePrompt) {
            setTimeout(finish, 300);
          } else {
            promptUser();
          }
        }
        break;
      }

      case "workspace_files":
        console.log(`\n${c.cyan}Workspace (${msg.path}):${c.reset}`);
        for (const entry of msg.entries || []) {
          console.log(`  ${entry.isDirectory ? "[DIR] " : "      "}${entry.path}`);
        }
        promptUser();
        break;

      case "workspace_file":
        console.log(`\n${c.cyan}--- ${msg.path} (${msg.size} bytes) ---${c.reset}\n${msg.content}`);
        promptUser();
        break;

      case "diagnostics_state":
        console.log(`\n${c.cyan}Diagnostics (${msg.report?.overallStatus}):${c.reset}`);
        console.log(JSON.stringify(msg.report, null, 2));
        promptUser();
        break;

      case "result":
        if (msg.id === "oneshot-1" && msg.result?.operationId) {
          oneshotOperationId = msg.result.operationId;
        }
        break;

      case "error":
        ensureNewline();
        console.error(`\n${c.red}[Agent Error] ${msg.message}${c.reset}`);
        isBusy = false;
        promptUser();
        break;
    }
  });

  ws.addEventListener("close", (ev) => {
    console.log(`\n${c.dim}Disconnected (code ${ev.code}).${c.reset}`);
    process.exit(0);
  });

  ws.addEventListener("error", (err) => {
    console.error(`${c.red}WebSocket error:${c.reset}`, err.message || err);
  });

  if (rl) {
    rl.on("line", async (line) => {
      promptVisible = false;
      const input = line.trim();
      if (!input) {
        promptUser();
        return;
      }
      if (input === "/exit" || input === "/quit") {
        finish();
        return;
      }
      if (input === "/abort") {
        ws.send(JSON.stringify({ id: crypto.randomUUID(), type: "abort" }));
        isBusy = false;
        promptUser();
        return;
      }
      if (input === "/diag") {
        ws.send(JSON.stringify({ id: crypto.randomUUID(), type: "diagnostics_get", probeVoice: true }));
        return;
      }
      if (input.startsWith("/ls")) {
        const path = input.slice(3).trim() || "/workspace";
        ws.send(JSON.stringify({ id: crypto.randomUUID(), type: "workspace_list", path }));
        return;
      }
      if (input.startsWith("/cat ")) {
        const path = input.slice(5).trim();
        ws.send(JSON.stringify({ id: crypto.randomUUID(), type: "workspace_read", path }));
        return;
      }
      if (input.startsWith("/sh ")) {
        const cmd = input.slice(4).trim();
        await runSandboxCommand(cmd, "/workspace", 120, false);
        promptUser();
        return;
      }

      isBusy = true;
      ws.send(
        JSON.stringify({
          id: crypto.randomUUID(),
          type: "submit",
          text: input,
          whenBusy: "followUp",
        })
      );
    });
  }
}

function extractMessageText(m) {
  if (typeof m.text === "string") return m.text;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.parts)) {
    return m.parts
      .map((p) => (typeof p === "string" ? p : p.text || p.content || (p.tool ? `[Tool: ${p.tool}]` : "")))
      .filter(Boolean)
      .join("\n");
  }
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => (typeof p === "string" ? p : p.text || ""))
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(m).slice(0, 2000);
}

const args = parseArgs(process.argv);
if (args.mode === "help") {
  console.log(
    `Usage:\n` +
      `  export CODING_AGENT_AUTH_TOKEN="<your-token>"\n` +
      `  node opencode-cli.mjs                        # Interactive agent chat\n` +
      `  node opencode-cli.mjs -p "Inspect workspace" # Single prompt\n` +
      `  node opencode-cli.mjs -e "git status"        # Direct MizanDevSandbox bash command`
  );
} else if (args.mode === "exec") {
  await runSandboxCommand(args.exec, args.cwd);
} else if (args.mode === "prompt") {
  await startAgentSession({ singlePrompt: args.prompt, initialSession: args.session });
} else {
  await startAgentSession({ initialSession: args.session });
}
