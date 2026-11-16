import { createInstalledSkillsPlugin } from "./installed-skills";
import { uploadWorkspaceFile, downloadWorkspaceFile } from "./workspace-transfer";
import { createModernWebGuidancePlugin } from "./modern-web-guidance";
import { DurableObject } from "cloudflare:workers";
import { Workspace, type DurableObjectStorageLike } from "@cloudflare/computer";
import { WorkerJavaScriptBackend } from "@cloudflare/computer/backends/worker-javascript";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import { routeAgentRequest } from "agents";
import { OpenCodeHarness } from "agents/harness/opencode";
import { Lifecycle } from "agents/lifecycle";
import {
  createModelRouter,
  loadModelRouterConfig,
  saveModelRouterConfig,
  type ModelRouterPatch
} from "./model-router";
import { createOperationalToolsPlugin } from "./github-tools";
import { MizanDevSandbox, createLinuxSandboxPlugin } from "../mizan-linux-sandbox/index.js";
import { WebSockets } from "agents/websockets";
import type { ModelRouterState } from "./protocol";
import { OpenCodeSessionSockets } from "./sockets";
import { JAVASCRIPT_BACKEND, workspacePlugin } from "./workspace";
import { createMizanMcpPlugin, MizanMcpManager } from "./mcp";
import { handleMcpHttpRequest } from "./mcp-http";
import {
  ADAPTIVE_LEARNINGS_STORAGE_KEY,
  createAdaptivePromptPlugin,
  newAdaptiveSessionState,
  type CodingLearning
} from "./adaptive-prompt";
import {
  auditConfigConflicts,
  correlateVoiceCallDiagnostics,
  createDiagnosticsPlugin,
  MizanDiagnosticsEngine
} from "./diagnostics";
import { createFactoryPlugin, MizanFactoryEngine } from "./factory";
import {
  createSubagentPlugin,
  SUBAGENT_DEFINITIONS,
  SubagentTaskManager
} from "./subagents";

/** A playable OpenCode instance backed by one Durable Object. */
export class OpenCodeAgent extends DurableObject<Env> {
  // Model routing keeps provider registration separate from session lifecycle.
  modelRouter = createModelRouter(this.env.AI);
  readonly adaptiveState = newAdaptiveSessionState();
  readonly diagnostics = new MizanDiagnosticsEngine(this.env);
  // Files in the object's own storage. `exec` runs JavaScript in a Worker
  // Loader isolate with no network of its own. `git` turns on
  // `workspace.git`, which `ws:git` uses to clone over HTTPS from the host.
  readonly workspace = new Workspace({
    // SAFETY: DurableObjectStorage has every member DurableObjectStorageLike
    // names; computer declares its own narrower type to avoid depending on
    // workers-types.
    storage: this.ctx.storage as unknown as DurableObjectStorageLike,
    git: createGitClient(),
    backends: [
      new WorkerJavaScriptBackend({
        id: JAVASCRIPT_BACKEND,
        loader: this.env.LOADER,
        root: "/workspace",
        access: "read-write",
        modules: { "ws:git": createGitModule({ allowNetwork: true }) }
      })
    ]
  });
  readonly mcp = new MizanMcpManager(this.ctx.storage as never, this.diagnostics);
  readonly factory = new MizanFactoryEngine(
    this.ctx.storage as never,
    this.workspace,
    this.env as never,
    this.diagnostics
  );
  readonly harness: OpenCodeHarness = new OpenCodeHarness({
    opencode: ({ storage }) =>
      OpenCodeWorkerd.create({
        // The object's storage, with OpenCode's tables under `opencode_`.
        storage,
        config: { default_agent: "build" },
        // OpenCode refreshes its model catalog from models.dev; this app
        // only uses the Workers AI models it names.
        models: { fetch: false },
        // OpenCode is silent unless given a log writer.
        log: {
          level: "warn",
          emit: (entry) =>
            console.warn(
              `opencode ${entry.level}: ${entry.message}`,
              entry.attributes,
              entry.cause
            )
        },
        plugins: [
          ...this.modelRouter.plugins,
          workspacePlugin(this.workspace, { adaptiveState: this.adaptiveState }),
          createAdaptivePromptPlugin(this.workspace, this.ctx.storage as never, {
            sessionState: this.adaptiveState,
            getWorkspaceContext: () => ({
              activeModelId: this.modelRouter.activeSelection.modelId,
              modelPolicy: this.modelRouter.config.policy,
              linuxSandboxEnabled: Boolean(this.env.MIZAN_DEV_SANDBOX)
            })
          }),
          createDiagnosticsPlugin(this.diagnostics, {
            getAdaptiveState: () => this.adaptiveState,
            getLearnings: async () =>
              (await this.ctx.storage.get<CodingLearning[]>(ADAPTIVE_LEARNINGS_STORAGE_KEY)) ?? []
          }),
          createFactoryPlugin(this.factory),
          createSubagentPlugin(this.subagents),
          createModernWebGuidancePlugin(),
          createInstalledSkillsPlugin(),
          createOperationalToolsPlugin(this.workspace, this.env, this.ctx.id.toString()),
          ...(this.env.MIZAN_DEV_SANDBOX
            ? [
                createLinuxSandboxPlugin(
                  this.env.MIZAN_DEV_SANDBOX,
                  this.ctx.id.toString(),
                  this.workspace as never
                )
              ]
            : []),
          createMizanMcpPlugin(this.mcp)
        ]
      }),
    // Low effort: with more, the model sometimes writes its whole answer
    // into its reasoning.
    defaults: {
      model: this.modelRouter.defaultModel,
      agent: "build"
    }
  });

  // App glue, not the harness: how this app puts sessions on a socket.
  readonly subagents: SubagentTaskManager = new SubagentTaskManager(
    this.workspace,
    this.diagnostics,
    this.harness
  );

  readonly sockets = new OpenCodeSessionSockets(
    this.harness,
    (tag) => this.ctx.getWebSockets(tag),
    {
      getState: () => this.#getModelRouterState(),
      updateState: (patch) => this.#updateModelRouterState(patch)
    },
    this.mcp,
    {
      list: () => this.subagents.list(),
      create: (role, task, reason) =>
        this.subagents.create(role as never, task, reason),
      reply: (taskId, reply, terminate) => this.subagents.reply(taskId, reply, terminate),
      destroy: (taskId) => this.subagents.destroy(taskId),
      setOnChange: (cb) => this.subagents.setOnChange(cb)
    },
    {
      list: async (path) => {
        const entries = await this.workspace.fs.readdir(path);
        return entries.map((entry) => ({
          name: entry.name,
          path: path === "/" ? `/${entry.name}` : `${path.replace(/\/$/, "")}/${entry.name}`,
          isDirectory: entry.isDirectory
        }));
      },
      read: async (path) => {
        const metadata = await this.workspace.fs.stat(path);
        if (!metadata.isFile) throw new Error("Only files can be opened");
        if (metadata.size > 256 * 1024) {
          throw new Error("This file is larger than the 256 KiB preview limit. Ask Mizan to inspect it instead.");
        }
        const content = await this.workspace.fs.readFile(path, "utf8");
        if (content.includes("\0")) {
          throw new Error("Binary files cannot be previewed as text. Attach the file to a chat message instead.");
        }
        return { content, size: metadata.size, modifiedAt: metadata.mtime };
      },
      uploadDirect: async (directory, name, bytes) => uploadWorkspaceFile(this.workspace.fs, Boolean(this.env.CODING_AGENT_AUTH_TOKEN?.trim()), directory, name, bytes),
      download: async (path) => downloadWorkspaceFile(this.workspace.fs, Boolean(this.env.CODING_AGENT_AUTH_TOKEN?.trim()), path),
      upload: async (name, bytes) => {
        const safeName = name
          .normalize("NFKC")
          .replace(/[^\p{L}\p{N}._-]+/gu, "-")
          .replace(/^\.+/, "")
          .slice(0, 96) || "attachment";
        await this.workspace.fs.mkdir("/workspace/uploads", { recursive: true });
        const path = `/workspace/uploads/${crypto.randomUUID()}-${safeName}`;
        await this.workspace.fs.writeFile(path, bytes);
        return { path, size: bytes.byteLength };
      }
    },
    {
      getReport: async (probeVoice = false) => {
        const learnings =
          (await this.ctx.storage.get<CodingLearning[]>(ADAPTIVE_LEARNINGS_STORAGE_KEY)) ?? [];
        return await this.diagnostics.generateReport({
          adaptiveState: this.adaptiveState,
          learnings,
          probeVoice
        });
      },
      correlateVoice: async (payload) => {
        const learnings =
          (await this.ctx.storage.get<CodingLearning[]>(ADAPTIVE_LEARNINGS_STORAGE_KEY)) ?? [];
        const report = await this.diagnostics.generateReport({
          adaptiveState: this.adaptiveState,
          learnings,
          probeVoice: true
        });
        const voiceCorrelation = correlateVoiceCallDiagnostics(payload);
        return { report, voiceCorrelation };
      },
      recordRpc: (operation, durationMs, ok, error) => {
        this.diagnostics.recordSpan({
          category: "ws_rpc",
          operation,
          durationMs,
          ok,
          ...(error ? { error } : {})
        });
      }
    },
    {
      getState: () => this.factory.getSnapshot(),
      publish: (payload) => this.factory.publishVersion(payload),
      activate: (slug, version) => this.factory.activateVersion(slug, version),
      rollback: (slug) => this.factory.rollbackVersion(slug),
      diff: async (slug, fromVersion, toVersion) => {
        await this.factory.diffVersions(slug, fromVersion, toVersion);
        return await this.factory.getSnapshot();
      },
      simulate: async (input) => {
        if (
          typeof input.version === "number" &&
          typeof input.compareWithVersion === "number"
        ) {
          await this.factory.compareVersionsAB({
            slug: input.slug,
            message: input.message,
            versionA: input.version,
            versionB: input.compareWithVersion
          });
        } else {
          await this.factory.simulateTurn({
            slug: input.slug,
            message: input.message,
            ...(typeof input.version === "number" ? { version: input.version } : {})
          });
        }
        return await this.factory.getSnapshot();
      },
      runGates: async (slug) => {
        await this.factory.runGates(slug);
        return await this.factory.getSnapshot();
      },
      exportBundle: async (slug, version) => {
        await this.factory.exportSignedBundle(slug, version);
        return await this.factory.getSnapshot();
      }
    }
  );
  readonly webSockets = new WebSockets(this.sockets.options());
  readonly lifecycle = Lifecycle.install(this)
    .use(this.webSockets)
    .use(this.harness);

  async #getModelRouterState(): Promise<ModelRouterState> {
    const storedConfig = await loadModelRouterConfig(this.ctx.storage);
    this.modelRouter = createModelRouter(this.env.AI, storedConfig);
    return {
      config: this.modelRouter.config,
      activeSelection: this.modelRouter.activeSelection,
      activeModel: this.modelRouter.defaultModel
    };
  }

  async #updateModelRouterState(
    patch: ModelRouterPatch
  ): Promise<ModelRouterState> {
    const current = await loadModelRouterConfig(this.ctx.storage);
    const candidate = createModelRouter(this.env.AI, {
      ...current,
      ...(patch.policy !== undefined ? { policy: patch.policy } : {}),
      ...(patch.selected !== undefined ? { selected: patch.selected } : {}),
      ...(patch.paidModelsApproved !== undefined
        ? { paidModelsApproved: patch.paidModelsApproved }
        : {})
    });
    await saveModelRouterConfig(this.ctx.storage, current, patch);
    this.modelRouter = candidate;
    return {
      config: candidate.config,
      activeSelection: candidate.activeSelection,
      activeModel: candidate.defaultModel
    };
  }

  /** MCP bridge RPCs: these operate on the same Workspace and OpenCodeHarness as the hosted agent. */
  async mcpListSessions(): Promise<unknown> {
    return await this.harness.sessions.list();
  }

  async mcpCreateSession(): Promise<{ id: string }> {
    const created = await this.harness.sessions.create();
    return { id: created.id };
  }

  async mcpAgentPrompt(input: { text: string; sessionId?: string }): Promise<unknown> {
    const text = input.text.trim();
    if (!text || text.length > 16000) throw new Error("Prompt must contain 1–16,000 characters.");
    const sessionId = input.sessionId?.trim() || (await this.harness.sessions.create()).id;
    const result = await this.harness.session(sessionId).prompt(text);
    const messages = Array.isArray(result.messages) ? result.messages : [];
    const lastAssistant = [...messages].reverse().find((item) => {
      if (typeof item !== "object" || item === null) return false;
      const value = item as Record<string, unknown>;
      const info = typeof value.info === "object" && value.info !== null ? value.info as Record<string, unknown> : {};
      return info.role === "assistant" || value.role === "assistant";
    });
    const assistant = typeof lastAssistant === "object" && lastAssistant !== null
      ? lastAssistant as Record<string, unknown>
      : undefined;
    const parts = Array.isArray(assistant?.parts) ? assistant.parts : Array.isArray(assistant?.content) ? assistant.content : [];
    const responseText = parts.flatMap((part) => {
      if (typeof part !== "object" || part === null) return [];
      const value = part as Record<string, unknown>;
      return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
    }).join("\n");
    return { sessionId, response: responseText || "The agent completed the operation; inspect the returned transcript for details.", transcript: messages.slice(-12) };
  }

  async mcpAbortSession(sessionId: string): Promise<{ aborted: boolean }> {
    return { aborted: await this.harness.session(sessionId).abort() };
  }

  async mcpWorkspaceList(path = "/workspace"): Promise<unknown> {
    const safePath = normalizeMcpWorkspacePath(path);
    const entries = await this.workspace.fs.readdir(safePath);
    return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory }));
  }

  async mcpWorkspaceRead(path: string): Promise<{ path: string; content: string; size: number; modifiedAt: number }> {
    const safePath = normalizeMcpWorkspacePath(path);
    const metadata = await this.workspace.fs.stat(safePath);
    if (!metadata.isFile) throw new Error("Only files can be read.");
    if (metadata.size > 256 * 1024) throw new Error("File exceeds the 256 KiB MCP read limit.");
    const content = await this.workspace.fs.readFile(safePath, "utf8");
    if (content.includes("\0")) throw new Error("Binary files cannot be read as text.");
    return { path: safePath, content, size: metadata.size, modifiedAt: metadata.mtime };
  }

  async mcpWorkspaceWrite(path: string, content: string, confirmed: boolean): Promise<{ path: string; bytesWritten: number }> {
    if (confirmed !== true) throw new Error("Safe Frame approval required: pass confirmed=true only after explicit user approval.");
    if (typeof content !== "string" || content.length > 1024 * 1024) throw new Error("Content must be text and no larger than 1 MiB.");
    const safePath = normalizeMcpWorkspacePath(path);
    const parent = safePath.slice(0, safePath.lastIndexOf("/")) || "/workspace";
    await this.workspace.fs.mkdir(parent, { recursive: true });
    await this.workspace.fs.writeFile(safePath, content);
    return { path: safePath, bytesWritten: new TextEncoder().encode(content).byteLength };
  }

  async mcpDiagnostics(probeVoice = false): Promise<unknown> {
    const learnings = (await this.ctx.storage.get<CodingLearning[]>(ADAPTIVE_LEARNINGS_STORAGE_KEY)) ?? [];
    return await this.diagnostics.generateReport({ adaptiveState: this.adaptiveState, learnings, probeVoice });
  }

  async mcpRemoteServersList(): Promise<unknown> {
    return await this.mcp.list();
  }

  async mcpRemoteServerProbe(name?: string): Promise<unknown> {
    return await this.mcp.probe(name);
  }

  /** Host startup, after the harness has opened OpenCode. */
  async onStart(): Promise<void> {
    await this.workspace.fs.mkdir("/workspace", { recursive: true });
    this.subagents.setOnChange((tasks) => this.sockets.broadcastSubagentTasks(tasks));
    await this.#getModelRouterState();
    this.factory.onStateChange((snapshot) => {
      this.sockets.broadcastFactoryState(snapshot);
    });
    await this.factory.getSnapshot();
    await this.sockets.reattach();
  }
}

function normalizeMcpWorkspacePath(rawPath: string): string {
  const value = rawPath.trim().replace(/\\/g, "/");
  if (!value || value.includes("\0") || value.split("/").some((part) => part === "..")) {
    throw new Error("Invalid workspace path.");
  }
  const normalized = value.startsWith("/workspace") ? value : `/workspace/${value.replace(/^\/+/, "")}`;
  if (normalized !== "/workspace" && !normalized.startsWith("/workspace/")) {
    throw new Error("MCP file access is restricted to /workspace.");
  }
  return normalized.replace(/\/{2,}/g, "/");
}

const AUTH_COOKIE_NAME = "mizan_coding_auth";

function parseCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function isAuthorizedRequest(request: Request, expectedToken: string): boolean {
  const bearer = request.headers.get("Authorization");
  if (bearer === `Bearer ${expectedToken}`) return true;
  const headerToken = request.headers.get("X-Coding-Agent-Token");
  if (headerToken === expectedToken) return true;
  const cookieToken = parseCookie(
    request.headers.get("Cookie"),
    AUTH_COOKIE_NAME
  );
  if (cookieToken === expectedToken) return true;
  return false;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const requiredToken = env.CODING_AGENT_AUTH_TOKEN?.trim();

      if (url.pathname === "/api/mcp") {
        return await handleMcpHttpRequest(request, env.MIZAN_MCP_AUTH_TOKEN, async (tool, args) => {
          const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : "mizan-mcp";
          if (!/^[A-Za-z0-9._:-]{1,128}$/.test(agentId)) throw new Error("Invalid agentId.");
          const stub = env.OpenCodeAgent.get(env.OpenCodeAgent.idFromName(agentId));
          switch (tool) {
            case "mizan_sessions_list": return await stub.mcpListSessions();
            case "mizan_session_create": return await stub.mcpCreateSession();
            case "mizan_agent_prompt": return await stub.mcpAgentPrompt({
              text: String(args.text ?? ""),
              ...(typeof args.sessionId === "string" ? { sessionId: args.sessionId } : {})
            });
            case "mizan_session_abort": return await stub.mcpAbortSession(String(args.sessionId ?? ""));
            case "mizan_workspace_list": return await stub.mcpWorkspaceList(typeof args.path === "string" ? args.path : "/workspace");
            case "mizan_workspace_read": return await stub.mcpWorkspaceRead(String(args.path ?? ""));
            case "mizan_workspace_write": return await stub.mcpWorkspaceWrite(String(args.path ?? ""), String(args.content ?? ""), args.confirmed === true);
            case "mizan_diagnostics": return await stub.mcpDiagnostics(args.probeVoice === true);
            case "mizan_remote_mcp_list": return await stub.mcpRemoteServersList();
            case "mizan_remote_mcp_probe": return await stub.mcpRemoteServerProbe(typeof args.name === "string" ? args.name : undefined);
            default: throw new Error(`Unsupported Mizan MCP tool: ${tool}`);
          }
        });
      }

      if (url.pathname === "/api/auth" && request.method === "GET") {
        if (!requiredToken) {
          return Response.json({ authenticated: true, mode: "open" });
        }
        return Response.json({
          authenticated: isAuthorizedRequest(request, requiredToken),
          mode: "token"
        });
      }

      if (url.pathname === "/api/auth" && request.method === "POST") {
        if (!requiredToken) {
          return Response.json({ authenticated: true, mode: "open" });
        }
        const body = (await request.json().catch(() => ({}))) as {
          token?: string;
        };
        if (typeof body.token !== "string" || body.token.trim() !== requiredToken) {
          return Response.json({ error: "Invalid auth token" }, { status: 401 });
        }
        const secure = url.protocol === "https:" ? "; Secure" : "";
        return new Response(JSON.stringify({ authenticated: true, mode: "token" }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": `${AUTH_COOKIE_NAME}=${encodeURIComponent(requiredToken)}; Path=/; HttpOnly; SameSite=Strict${secure}`
          }
        });
      }

      if (requiredToken && url.pathname.startsWith("/agents/")) {
        if (!isAuthorizedRequest(request, requiredToken)) {
          return Response.json(
            { error: "Unauthorized: valid CODING_AGENT_AUTH_TOKEN required" },
            { status: 401 }
          );
        }
      }

      if (url.pathname === "/api/mcp/diagnostics" && (request.method === "GET" || request.method === "POST")) {
        if (requiredToken && !isAuthorizedRequest(request, requiredToken)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const configAudit = auditConfigConflicts(env);
        return Response.json({
          jsonrpc: "2.0",
          server: "mizan-opencode-diagnostics-mcp",
          version: "1.0.0",
          capabilities: {
            tools: ["mizan_run_diagnostics", "mizan_voice_diagnostics", "invoke_subagent", "mcp_probe_server"],
            subagents: Object.keys(SUBAGENT_DEFINITIONS)
          },
          configAudit
        });
      }

      if (url.pathname === "/sandbox/run" && request.method === "POST") {
        if (requiredToken && !isAuthorizedRequest(request, requiredToken)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = (await request.json().catch(() => ({}))) as {
          command?: string;
          sandboxId?: string;
          confirmed?: boolean;
          cwd?: string;
          timeoutSeconds?: number;
          background?: boolean;
          files?: { path: string; content: string }[];
        };
        if (body.confirmed !== true) {
          return Response.json({ error: "Safe Frame confirmation required" }, { status: 403 });
        }
        if (
          typeof body.sandboxId !== "string" ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(body.sandboxId)
        ) {
          return Response.json({ error: "Invalid sandboxId" }, { status: 400 });
        }
        if (typeof body.command !== "string" || !body.command.trim()) {
          return Response.json({ error: "Missing command" }, { status: 400 });
        }
        if (body.files !== undefined && !Array.isArray(body.files)) {
          return Response.json({ error: "Invalid files" }, { status: 400 });
        }

        const stub = env.MIZAN_DEV_SANDBOX.get(
          env.MIZAN_DEV_SANDBOX.idFromName("route:" + body.sandboxId)
        );
        const result = await stub.runCommand(body.command, body.files ?? [], {
          cwd: body.cwd,
          timeoutSeconds: body.timeoutSeconds,
          background: body.background
        });
        return Response.json(result);
      }

      return (
        (await routeAgentRequest(request, env, { cors: true })) ??
        new Response("Not found", { status: 404 })
      );
    } catch (error) {
      console.error("OpenCode playground request failed", error);
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  }
} satisfies ExportedHandler<Env>;

export { MizanDevSandbox };
