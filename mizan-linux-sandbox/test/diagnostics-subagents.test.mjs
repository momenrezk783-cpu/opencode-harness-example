import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Allow Node's native TypeScript runner to resolve extensionless relative `.ts` imports used by Vite/Wrangler
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".js") &&
      !specifier.endsWith(".mjs")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  }
});

const {
  MizanDiagnosticsEngine,
  auditConfigConflicts,
  correlateVoiceCallDiagnostics,
  createDiagnosticsPlugin
} = await import("../../src/diagnostics.ts");

const {
  SUBAGENT_DEFINITIONS,
  createSubagentPlugin
} = await import("../../src/subagents.ts");

const {
  MizanMcpManager,
  createMizanMcpPlugin,
  validateMcpServerInput
} = await import("../../src/mcp.ts");

test("MizanDiagnosticsEngine computes p50/p95/p99 and flags latency & error-rate bottlenecks", async () => {
  const engine = new MizanDiagnosticsEngine({
    AI: {},
    LOADER: {}
  });

  // Record 18 fast spans and 2 slow spans (> 2500ms) for tool_exec so p95 exceeds 2500ms
  for (let i = 0; i < 18; i++) {
    engine.recordSpan({
      category: "tool_exec",
      operation: "github_get_file",
      durationMs: 120 + i,
      ok: true
    });
  }
  engine.recordSpan({
    category: "tool_exec",
    operation: "linux_exec",
    durationMs: 2800,
    ok: true
  });
  engine.recordSpan({
    category: "tool_exec",
    operation: "linux_exec",
    durationMs: 3200,
    ok: true
  });

  // Record elevated error rate (>= 20% across >= 3 calls) for ws_rpc
  engine.recordSpan({
    category: "ws_rpc",
    operation: "send_message",
    durationMs: 40,
    ok: true
  });
  engine.recordSpan({
    category: "ws_rpc",
    operation: "send_message",
    durationMs: 55,
    ok: false,
    error: "Upstream model timeout"
  });
  engine.recordSpan({
    category: "ws_rpc",
    operation: "send_message",
    durationMs: 60,
    ok: true
  });

  const metrics = engine.getCategoryMetrics();
  const toolMetrics = metrics.find((m) => m.category === "tool_exec");
  assert.ok(toolMetrics);
  assert.equal(toolMetrics.count, 20);
  assert.equal(toolMetrics.p95Ms, 2800);
  assert.equal(toolMetrics.p99Ms, 3200);
  assert.equal(toolMetrics.bottleneckDetected, true);
  assert.match(toolMetrics.bottleneckReason ?? "", /high p95 latency/);

  const wsMetrics = metrics.find((m) => m.category === "ws_rpc");
  assert.ok(wsMetrics);
  assert.equal(wsMetrics.count, 3);
  assert.equal(wsMetrics.errorCount, 1);
  assert.equal(wsMetrics.bottleneckDetected, true);
  assert.match(wsMetrics.bottleneckReason ?? "", /elevated error rate/);
});

test("auditConfigConflicts identifies mismatched bindings without leaking secrets", () => {
  const secretToken = "cf_secret_token_do_not_leak_987654321";
  const audit = auditConfigConflicts({
    AI: {},
    LOADER: undefined,
    CLOUDFLARE_API_TOKEN: secretToken,
    CLOUDFLARE_ACCOUNT_ID: "",
    GITHUB_ALLOWED_REPOS: "momenrezk783-cpu/opencode-harness-example",
    GITHUB_TOKEN: ""
  });

  const core = audit.find((a) => a.id === "core_bindings");
  assert.equal(core?.status, "conflict");

  const cfPair = audit.find((a) => a.id === "cloudflare_api_pair");
  assert.equal(cfPair?.status, "conflict");
  assert.match(cfPair?.summary ?? "", /CLOUDFLARE_API_TOKEN is set without CLOUDFLARE_ACCOUNT_ID/);

  const gh = audit.find((a) => a.id === "github_integration");
  assert.equal(gh?.status, "conflict");

  const serialized = JSON.stringify(audit);
  assert.equal(serialized.includes(secretToken), false, "Secret value must never appear in audit report");
});

test("probeVoiceAgent connects via MIZAN_VOICE_AGENT Service Binding and correlates call telemetry", async () => {
  let calledUrl = "";
  const mockVoiceFetcher = {
    async fetch(req) {
      calledUrl = req instanceof Request ? req.url : String(req);
      return new Response(JSON.stringify({ ok: true, service: "mizan-consult" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  };

  const engine = new MizanDiagnosticsEngine({
    AI: {},
    LOADER: {},
    MIZAN_VOICE_AGENT: mockVoiceFetcher
  });

  const health = await engine.probeVoiceAgent(true);
  assert.equal(health.reachable, true);
  assert.equal(health.connectionMode, "service_binding");
  assert.equal(health.workerName, "mizan-consult");
  assert.match(calledUrl, /\/health$/);

  const correlation = correlateVoiceCallDiagnostics({
    callId: "call_test_42",
    intentId: "book_appointment",
    intentResolved: false,
    handedOff: true,
    endReason: "caller_requested_human",
    totalTurns: 8,
    honorificHits: 2,
    msaHits: 1,
    llmErrors: 1,
    slotFailures: { client_phone: 2 },
    transcriptExcerpt: "أهلاً بحضرتك يا فندم تحت أمرك"
  });

  assert.equal(correlation.callId, "call_test_42");
  assert.equal(correlation.severity, "critical");
  assert.ok(correlation.rootCauses.some((c) => c.includes("Anthropic LLM")));
  assert.ok(correlation.rootCauses.some((c) => c.includes("Output guard (src/guard.ts)")));
  assert.ok(correlation.rootCauses.some((c) => c.includes("client_phone (2x)")));
  assert.ok(correlation.rootCauses.some((c) => c.includes("human handoff")));

  // Verify plugin tool registration
  const addedTools = new Map();
  const plugin = createDiagnosticsPlugin(engine);
  await plugin.setup({
    tool: {
      async transform(cb) {
        cb({
          add(toolDef) {
            addedTools.set(toolDef.name, toolDef);
          }
        });
      }
    }
  });
  assert.equal(addedTools.has("mizan_run_diagnostics"), true);
  assert.equal(addedTools.has("mizan_voice_diagnostics"), true);
});

test("createSubagentPlugin executes researcher, security_gate, voice_diagnostics, and worker_auditor roles", async () => {
  assert.deepEqual(Object.keys(SUBAGENT_DEFINITIONS).sort(), [
    "factory_architect",
    "red_team_evaluator",
    "researcher",
    "security_gate",
    "voice_diagnostics",
    "worker_auditor"
  ]);

  const mockFiles = new Map([
    [
      "/workspace/src/index.ts",
      "// TODO: refactor handler\nexport const token = 'ghp_1234567890abcdefghijklmnopqrstuv';\n"
    ]
  ]);

  const mockWorkspace = {
    fs: {
      async stat(path) {
        if (path === "/workspace") {
          return { isDirectory: true, isFile: false, size: 0 };
        }
        if (mockFiles.has(path)) {
          return {
            isDirectory: false,
            isFile: true,
            size: mockFiles.get(path).length
          };
        }
        throw new Error("ENOENT");
      },
      async readdir(path) {
        if (path === "/workspace") {
          return [{ name: "src", isDirectory: true, isFile: false }];
        }
        return [];
      },
      async readFile(path) {
        if (mockFiles.has(path)) return mockFiles.get(path);
        throw new Error("ENOENT");
      }
    }
  };

  const engine = new MizanDiagnosticsEngine({ AI: {}, LOADER: {} });
  const plugin = createSubagentPlugin(mockWorkspace, engine);
  let invokeTool = null;
  await plugin.setup({
    tool: {
      async transform(cb) {
        cb({
          add(def) {
            if (def.name === "invoke_subagent") invokeTool = def;
          }
        });
      }
    }
  });

  assert.ok(invokeTool, "invoke_subagent tool should be registered");

  // 1. Researcher role
  const resResearch = await invokeTool.execute({
    role: "researcher",
    task: "Inspect src/index.ts for TODOs",
    context_paths: ["src/index.ts"]
  });
  const reportResearch = JSON.parse(resResearch.content);
  assert.equal(reportResearch.ok, true);
  assert.equal(reportResearch.subagentRole, "researcher");
  assert.ok(reportResearch.findings.some((f) => f.includes("found 1 TODO/FIXME")));

  // 2. Security Gate role (should catch and redact the ghp_ token)
  const resSecurity = await invokeTool.execute({
    role: "security_gate",
    task: "Audit src/index.ts before commit",
    context_paths: ["/workspace/src/index.ts"]
  });
  const reportSecurity = JSON.parse(resSecurity.content);
  assert.equal(reportSecurity.subagentRole, "security_gate");
  assert.ok(
    reportSecurity.findings.some((f) => f.includes("SECURITY ALERT") && f.includes("GitHub Personal Access Token"))
  );
  assert.equal(
    resSecurity.content.includes("ghp_1234567890abcdefghijklmnopqrstuv"),
    false,
    "Security report must redact the actual secret token"
  );

  // 3. Worker Auditor role
  const resAuditor = await invokeTool.execute({
    role: "worker_auditor",
    task: "Audit Worker bindings"
  });
  const reportAuditor = JSON.parse(resAuditor.content);
  assert.equal(reportAuditor.subagentRole, "worker_auditor");
  assert.ok(reportAuditor.findings.some((f) => f.includes("Workers AI & Loader")));
});

test("MizanMcpManager validates SSRF rules, binds {env:...} headers, and probes latency", async () => {
  // Valid server with authHeaderEnv
  const valid = validateMcpServerInput("cloudflare-docs", "https://mcp.cloudflare.com/sse", "CF_MCP_TOKEN");
  assert.equal(valid.name, "cloudflare-docs");
  assert.equal(valid.authHeaderEnv, "CF_MCP_TOKEN");

  // Reject raw secret passed as env var name
  assert.throws(
    () => validateMcpServerInput("bad-auth", "https://mcp.cloudflare.com/sse", "sk-ant-12345"),
    /Auth environment variable name must be uppercase/
  );

  // Reject private/localhost SSRF targets
  assert.throws(
    () => validateMcpServerInput("local-ssrf", "https://localhost:8443/mcp"),
    /Local and private network/
  );
  assert.throws(
    () => validateMcpServerInput("ip-ssrf", "https://169.254.169.254/latest/meta-data"),
    /public DNS hostname/
  );

  // Manager probe & OpenCode config header binding
  const store = new Map();
  const storage = {
    async get(k) {
      return store.get(k);
    },
    async put(k, v) {
      store.set(k, v);
    }
  };
  const configuredEntries = new Map();
  const mockApi = {
    async list() {
      return { data: [{ name: "mizan-cloudflare-docs", state: { status: "ready" } }] };
    },
    async transform(cb) {
      cb({
        list: () => [...configuredEntries.entries()],
        set: (name, cfg) => configuredEntries.set(name, cfg),
        remove: (name) => configuredEntries.delete(name)
      });
    },
    async reload() {}
  };

  const engine = new MizanDiagnosticsEngine({ AI: {}, LOADER: {} });
  const manager = new MizanMcpManager(storage, engine);

  // A brand-new workspace starts with no third-party MCP server seeded.
  const freshStore = new Map();
  const freshManager = new MizanMcpManager({
    async get(k) { return freshStore.get(k); },
    async put(k, v) { freshStore.set(k, v); }
  });
  const freshEntries = new Map();
  await freshManager.initialize({
    async list() { return { data: [] }; },
    async transform(cb) {
      cb({
        list: () => [...freshEntries.entries()],
        set: (name, cfg) => freshEntries.set(name, cfg),
        remove: (name) => freshEntries.delete(name)
      });
    },
    async reload() {}
  });
  assert.deepEqual((await freshManager.list()).servers, []);
  assert.equal(freshEntries.size, 0);

  // Must NOT throw "#requireApi: MCP manager is not ready" when called before initialize(api) (e.g. on #onConnect while OpenCode is hibernated)
  const initialList = await manager.list();
  assert.deepEqual(initialList.servers, []);
  await manager.add("cloudflare-docs", "https://mcp.cloudflare.com/sse", "CF_MCP_TOKEN");
  const preInitList = await manager.list();
  assert.equal(preInitList.servers.length, 1);
  assert.equal(preInitList.servers[0].status, "ready");

  await manager.initialize(mockApi);

  const openCodeEntry = configuredEntries.get("mizan-cloudflare-docs");
  assert.deepEqual(openCodeEntry.headers, {
    Authorization: "Bearer {env:CF_MCP_TOKEN}"
  });

  const probed = await manager.probe("cloudflare-docs", async () => new Response(null, { status: 401 }));
  assert.equal(probed.servers.length, 1);
  assert.equal(typeof probed.servers[0].latencyMs, "number");
  assert.equal(probed.servers[0].healthError, undefined);

  const addedMcpTools = new Set();
  const plugin = createMizanMcpPlugin(manager);
  await plugin.setup({
    mcp: mockApi,
    tool: {
      async transform(cb) {
        cb({
          add(def) {
            addedMcpTools.add(def.name);
          }
        });
      }
    }
  });
  assert.equal(addedMcpTools.has("mcp_list_servers"), true);
  assert.equal(addedMcpTools.has("mcp_probe_server"), true);
});

test("createLinuxSandboxPlugin syncs /workspace files bidirectionally and returns CONFIRMATION_REQUIRED when unconfirmed", async () => {
  const { createLinuxSandboxPlugin } = await import("../linux-exec.ts");

  const workspaceMap = new Map([
    ["/workspace/hello.txt", "from-durable-object"]
  ]);

  const mockWorkspace = {
    fs: {
      async readdir(dir) {
        if (dir === "/workspace") {
          return [{ name: "hello.txt", isDirectory: false, isFile: true }];
        }
        return [];
      },
      async stat(path) {
        const val = workspaceMap.get(path) ?? "";
        return { isDirectory: false, isFile: true, size: val.length };
      },
      async readFile(path) {
        return workspaceMap.get(path) ?? "";
      },
      async mkdir() {},
      async writeFile(path, content) {
        workspaceMap.set(path, String(content));
      }
    }
  };

  let receivedFiles = [];
  let receivedOpts = {};
  const mockNamespace = {
    idFromName(name) {
      return name;
    },
    get() {
      return {
        async getStatus() {
          return {
            running: true,
            cwd: "/workspace",
            defaultTimeoutSeconds: 60,
            maxTimeoutSeconds: 120,
            internetEnabled: true,
            versions: "node: v22.0.0, git: 2.47.0",
            syncedFiles: 1,
            skippedFiles: 0,
            files: ["/workspace/hello.txt"]
          };
        },
        async syncWorkspace(incoming) {
          receivedFiles = incoming;
          return {
            files: [
              ...incoming,
              { path: "/workspace/created-in-container.txt", content: "from-container" }
            ],
            syncedFiles: 2,
            skippedFiles: 0
          };
        },
        async runCommand(command, incoming, opts) {
          receivedFiles = incoming;
          receivedOpts = opts;
          return {
            status: "ok",
            exitCode: 0,
            timedOut: false,
            timeoutSeconds: opts?.timeoutSeconds ?? 60,
            cwd: opts?.cwd ?? "/workspace",
            stdout: `ran: ${command}`,
            stderr: "",
            files: [
              ...incoming,
              { path: "/workspace/output.txt", content: "generated-by-linux-exec" }
            ],
            syncedFiles: 2,
            skippedFiles: 0
          };
        }
      };
    }
  };

  const tools = new Map();
  const plugin = createLinuxSandboxPlugin(mockNamespace, "agent-123", mockWorkspace);
  await plugin.setup({
    tool: {
      async transform(cb) {
        cb({
          add(def) {
            tools.set(def.name, def);
          }
        });
      }
    }
  });

  assert.equal(tools.has("linux_exec"), true);
  assert.equal(tools.has("linux_sync_workspace"), true);
  assert.equal(tools.has("linux_sandbox_status"), true);

  // 1. Read-only status requires no confirmation
  const statusRes = await tools.get("linux_sandbox_status").execute({});
  const statusJson = JSON.parse(statusRes.content);
  assert.equal(statusJson.internetEnabled, true);
  assert.equal(statusJson.defaultTimeoutSeconds, 60);

  // 2. Unconfirmed linux_exec returns CONFIRMATION_REQUIRED instead of throwing
  const gateRes = await tools.get("linux_exec").execute({
    command: "git clone https://github.com/octocat/Hello-World.git",
    confirmed: false
  });
  assert.match(gateRes.content, /CONFIRMATION_REQUIRED \(Safe Frame\)/);

  // 3. Confirmed linux_exec syncs /workspace -> container and persists container -> /workspace
  const execRes = await tools.get("linux_exec").execute({
    command: "npm test",
    confirmed: true,
    cwd: "/workspace/app",
    timeoutSeconds: 90,
    background: false
  });
  const execJson = JSON.parse(execRes.content);
  assert.equal(execJson.status, "ok");
  assert.equal(execJson.exitCode, 0);
  assert.equal(receivedFiles.some((f) => f.path === "/workspace/hello.txt"), true);
  assert.equal(receivedOpts.timeoutSeconds, 90);
  assert.equal(receivedOpts.cwd, "/workspace/app");
  assert.equal(workspaceMap.get("/workspace/output.txt"), "generated-by-linux-exec");
});

test("Studio bridge tools (studio_status, studio_simulate_turn, studio_run_gates) prefer Service Binding and exclude human-only publish/activate/export", async () => {
  const requests = [];
  const mockStudioBinding = {
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({
        path: url.pathname,
        method: req.method,
        auth: req.headers.get("Authorization"),
        body: req.method === "POST" ? await req.json() : null
      });
      if (url.pathname === "/api/ops/status") {
        return new Response(
          JSON.stringify({ ok: true, environment: "staging", runtimeVersion: "v2.2.0-studio-dev", agents: [] }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/ops/agents/simulate-turn") {
        return new Response(
          JSON.stringify({
            ok: true,
            configVersion: 2,
            scrubbedInput: "رقمي [رقم موبايل]",
            reply: "أهلاً بيك، المواعيد من 10 لـ 10.",
            guardViolations: []
          }),
          { status: 200 }
        );
      }
      if (url.pathname === "/api/ops/gates/run") {
        return new Response(
          JSON.stringify({ ok: true, gates: [{ id: "pii_scrubber", status: "PASSED" }] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    }
  };

  const engine = new MizanDiagnosticsEngine({
    AI: {},
    LOADER: {},
    MIZAN_VOICE_AGENT: mockStudioBinding,
    MIZAN_VOICE_AGENT_URL: "https://fallback-should-not-be-used.example.com",
    STUDIO_API_TOKEN: "secret-studio-bearer-token-123456"
  });

  const tools = new Map();
  const plugin = createDiagnosticsPlugin(engine);
  await plugin.setup({
    tool: {
      async transform(cb) {
        cb({
          add(def) {
            tools.set(def.name, def);
          }
        });
      }
    }
  });

  assert.equal(tools.has("studio_status"), true);
  assert.equal(tools.has("studio_simulate_turn"), true);
  assert.equal(tools.has("studio_run_gates"), true);
  assert.equal(tools.has("studio_publish"), false, "publish must remain human-only");
  assert.equal(tools.has("studio_activate"), false, "activate must remain human-only");
  assert.equal(tools.has("studio_export"), false, "export must remain human-only");

  const st = JSON.parse((await tools.get("studio_status").execute({})).content);
  assert.equal(st.ok, true);
  assert.equal(st.connectionMode, "service_binding");

  const sim = JSON.parse(
    (await tools.get("studio_simulate_turn").execute({ tenant_id: "alex-pilot-01", message: "رقمي 01012345678" }))
      .content
  );
  assert.equal(sim.ok, true);
  assert.equal(sim.configVersion, 2);

  const gates = JSON.parse((await tools.get("studio_run_gates").execute({})).content);
  assert.equal(gates.ok, true);

  assert.equal(requests.length, 3);
  assert.equal(requests[0].auth, "Bearer secret-studio-bearer-token-123456");
  assert.equal(requests[1].body.tenantId, "alex-pilot-01");
});
