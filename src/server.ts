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

/** A playable OpenCode instance backed by one Durable Object. */
export class OpenCodeAgent extends DurableObject<Env> {
  // Model routing keeps provider registration separate from session lifecycle.
  modelRouter = createModelRouter(this.env.AI);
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
  readonly mcp = new MizanMcpManager(this.ctx.storage as never);
  readonly harness = new OpenCodeHarness({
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
          workspacePlugin(this.workspace),
          createOperationalToolsPlugin(this.workspace, this.env),
          createLinuxSandboxPlugin(this.env.MIZAN_DEV_SANDBOX, this.ctx.id.toString()),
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
  readonly sockets = new OpenCodeSessionSockets(
    this.harness,
    (tag) => this.ctx.getWebSockets(tag),
    {
      getState: () => this.#getModelRouterState(),
      updateState: (patch) => this.#updateModelRouterState(patch)
    },
    this.mcp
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

  /** Host startup, after the harness has opened OpenCode. */
  async onStart(): Promise<void> {
    await this.#getModelRouterState();
    await this.sockets.reattach();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (url.pathname === "/api/auth" && request.method === "POST") {
        return Response.json({ authenticated: true, mode: "open" });
      }

      if (url.pathname === "/sandbox/run" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          command?: string;
          sandboxId?: string;
          confirmed?: boolean;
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
        const result = await stub.runCommand(body.command, body.files ?? []);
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
