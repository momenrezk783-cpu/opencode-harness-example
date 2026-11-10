import type { Plugin } from "@opencode/plugin";
import type { MizanDiagnosticsEngine } from "./diagnostics";

export type StoredMcpServer = {
  name: string;
  url: string;
  enabled: boolean;
  authHeaderEnv?: string;
  latencyMs?: number;
  lastCheckedAt?: number;
  healthError?: string;
};

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

type McpEditor = {
  list(): readonly (readonly [string, unknown])[];
  set(
    name: string,
    config: {
      type: "remote";
      url: string;
      disabled?: boolean;
      headers?: Record<string, string>;
    }
  ): void;
  remove(name: string): void;
};

type McpApi = {
  list(): Promise<unknown>;
  transform(callback: (editor: McpEditor) => void): Promise<unknown>;
  reload(): Promise<void>;
};

const STORAGE_KEY = "mizan.remote-mcp.v1";
const CONFIG_PREFIX = "mizan-";
const NAME_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

export function validateMcpServerInput(
  name: string,
  url: string,
  authHeaderEnv?: string
): StoredMcpServer {
  const normalizedName = name.trim().toLowerCase();
  if (!NAME_PATTERN.test(normalizedName)) {
    throw new Error(
      "Server name must be 2–40 characters: lowercase letters, numbers, and hyphens; it must start with a letter."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Enter a valid HTTPS MCP server URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only HTTPS remote MCP servers are supported in this release.");
  }
  const host = parsed.hostname.toLowerCase();
  const isIpv4Literal =
    host.split(".").length === 4 &&
    host
      .split(".")
      .every(
        (part) =>
          part.length > 0 &&
          [...part].every((char) => char >= "0" && char <= "9")
      );
  if (host.startsWith("[") || isIpv4Literal || parsed.username || parsed.password) {
    throw new Error(
      "Use a public DNS hostname without embedded credentials for a remote MCP server."
    );
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "169.254.169.254" ||
    host === "::1" ||
    host.startsWith("[fc") ||
    host.startsWith("[fd") ||
    host.startsWith("[fe80:")
  ) {
    throw new Error(
      "Local and private network addresses cannot be used as remote MCP servers."
    );
  }
  parsed.hash = "";

  let normalizedEnv: string | undefined;
  if (typeof authHeaderEnv === "string" && authHeaderEnv.trim() !== "") {
    const candidate = authHeaderEnv.trim();
    if (!ENV_VAR_PATTERN.test(candidate)) {
      throw new Error(
        "Auth environment variable name must be uppercase letters, digits, and underscores (e.g., GITHUB_TOKEN). Never pass a raw secret."
      );
    }
    normalizedEnv = candidate;
  }

  return {
    name: normalizedName,
    url: parsed.toString(),
    enabled: true,
    ...(normalizedEnv ? { authHeaderEnv: normalizedEnv } : {})
  };
}

export class MizanMcpManager {
  #storage: Storage;
  #diagnostics?: MizanDiagnosticsEngine;
  #servers: Record<string, StoredMcpServer> = {};
  #loaded = false;
  #api: McpApi | undefined;

  constructor(storage: Storage, diagnostics?: MizanDiagnosticsEngine) {
    this.#storage = storage;
    this.#diagnostics = diagnostics;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#servers =
      (await this.#storage.get<Record<string, StoredMcpServer>>(STORAGE_KEY)) ?? {};
    this.#loaded = true;
  }

  async initialize(api: McpApi): Promise<void> {
    this.#api = api;
    const storedServers =
      await this.#storage.get<Record<string, StoredMcpServer>>(STORAGE_KEY);
    // Seed one public, no-auth Remote MCP server only for a brand-new workspace.
    // An existing (even empty) saved configuration is always respected.
    this.#servers = storedServers ?? {
      "microsoft-learn": validateMcpServerInput(
        "microsoft-learn",
        "https://learn.microsoft.com/api/mcp"
      )
    };
    if (storedServers === undefined) {
      await this.#storage.put(STORAGE_KEY, this.#servers);
    }
    this.#loaded = true;
    await api.transform((editor) => {
      for (const [name] of editor.list()) {
        if (
          name.startsWith(CONFIG_PREFIX) &&
          !this.#servers[name.slice(CONFIG_PREFIX.length)]
        ) {
          editor.remove(name);
        }
      }
      for (const server of Object.values(this.#servers)) {
        editor.set(`${CONFIG_PREFIX}${server.name}`, {
          type: "remote",
          url: server.url,
          disabled: !server.enabled,
          ...(server.authHeaderEnv
            ? {
                headers: {
                  Authorization: `Bearer {env:${server.authHeaderEnv}}`
                }
              }
            : {})
        });
      }
    });
  }

  async list(): Promise<{
    servers: Array<StoredMcpServer & { status?: string }>;
  }> {
    await this.#ensureLoaded();
    if (!this.#api) {
      return {
        servers: Object.values(this.#servers).map((server) => ({
          ...server,
          status: server.healthError
            ? "degraded"
            : server.enabled
              ? "ready"
              : "disabled"
        }))
      };
    }
    let statuses = new Map<string, string>();
    try {
      const result = (await this.#api.list()) as {
        data?: Array<{ name?: string; state?: { status?: string } }>;
      };
      statuses = new Map(
        (result.data ?? []).map((item) => [
          item.name ?? "",
          item.state?.status ?? "unknown"
        ])
      );
    } catch {
      // OpenCode instance may be hibernated; fall back to stored status
    }
    return {
      servers: Object.values(this.#servers).map((server) => ({
        ...server,
        status:
          statuses.get(`${CONFIG_PREFIX}${server.name}`) ??
          (server.healthError
            ? "degraded"
            : server.enabled
              ? "ready"
              : "disabled")
      }))
    };
  }

  async add(name: string, url: string, authHeaderEnv?: string): Promise<void> {
    await this.#ensureLoaded();
    const server = validateMcpServerInput(name, url, authHeaderEnv);
    if (this.#servers[server.name]) {
      throw new Error("A server with this name already exists.");
    }
    this.#servers = { ...this.#servers, [server.name]: server };
    await this.#persistAndReload();
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    await this.#ensureLoaded();
    const current = this.#servers[name];
    if (!current) throw new Error("MCP server not found.");
    this.#servers = { ...this.#servers, [name]: { ...current, enabled } };
    await this.#persistAndReload();
  }

  async remove(name: string): Promise<void> {
    await this.#ensureLoaded();
    if (!this.#servers[name]) throw new Error("MCP server not found.");
    const next = { ...this.#servers };
    delete next[name];
    this.#servers = next;
    await this.#persistAndReload();
  }

  /**
   * Performs an SSRF-safe health & latency check against one or all configured
   * Remote MCP servers and records telemetry in `MizanDiagnosticsEngine`.
   */
  async probe(
    targetName?: string,
    customFetch: typeof fetch = fetch
  ): Promise<{ servers: Array<StoredMcpServer & { status?: string }> }> {
    await this.#ensureLoaded();
    const targets = targetName
      ? [this.#servers[targetName.trim().toLowerCase()]].filter(
          (item): item is StoredMcpServer => Boolean(item)
        )
      : Object.values(this.#servers).filter((item) => item.enabled);

    if (targetName && targets.length === 0) {
      throw new Error(`MCP server "${targetName}" not found.`);
    }

    for (const server of targets) {
      const start = performance.now();
      let latencyMs = 0;
      let healthError: string | undefined;
      try {
        // Re-validate URL for SSRF defense-in-depth before fetching
        validateMcpServerInput(server.name, server.url, server.authHeaderEnv);
        const res = await customFetch(server.url, {
          method: "HEAD",
          signal: AbortSignal.timeout(5000)
        });
        latencyMs = Math.round((performance.now() - start) * 100) / 100;
        // 401/403/405 on an MCP endpoint still proves the HTTPS server is reachable
        const reachable =
          res.ok || res.status === 401 || res.status === 403 || res.status === 405;
        if (!reachable) {
          healthError = `HTTP ${res.status}`;
        }
        this.#diagnostics?.recordSpan({
          category: "mcp_probe",
          operation: `mcp:${server.name}`,
          durationMs: latencyMs,
          ok: reachable,
          ...(healthError ? { error: healthError } : {})
        });
      } catch (error) {
        latencyMs = Math.round((performance.now() - start) * 100) / 100;
        healthError = error instanceof Error ? error.message : String(error);
        this.#diagnostics?.recordSpan({
          category: "mcp_probe",
          operation: `mcp:${server.name}`,
          durationMs: latencyMs,
          ok: false,
          error: healthError
        });
      }

      this.#servers = {
        ...this.#servers,
        [server.name]: {
          ...server,
          latencyMs,
          lastCheckedAt: Date.now(),
          ...(healthError ? { healthError } : { healthError: undefined })
        }
      };
    }

    await this.#storage.put(STORAGE_KEY, this.#servers);
    return await this.list();
  }

  async #persistAndReload(): Promise<void> {
    await this.#storage.put(STORAGE_KEY, this.#servers);
    if (!this.#api) return;
    try {
      await this.#api.reload();
    } catch {
      // OpenCode instance may be hibernated; initialize() will sync on next wake
    }
  }
}

export function createMizanMcpPlugin(manager: MizanMcpManager): Plugin.Plugin {
  return {
    id: "mizan.remote-mcp",
    async setup(ctx) {
      await manager.initialize(ctx.mcp as unknown as McpApi);
      if (ctx.tool && typeof ctx.tool.transform === "function") {
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "mcp_list_servers",
            description:
              "List configured Remote MCP servers, their enabled status, last probe latency, and health status.",
            input: {
              type: "object",
              properties: {}
            },
            options: { codemode: false },
            async execute() {
              const state = await manager.list();
              return { content: JSON.stringify(state, null, 2) };
            }
          });

          editor.add({
            name: "mcp_probe_server",
            description:
              "Probe reachability and measure round-trip latency for a configured Remote MCP server (or all enabled MCP servers if name is omitted).",
            input: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  description: "Optional MCP server name to probe."
                }
              }
            },
            options: { codemode: false },
            async execute(input) {
              const args =
                typeof input === "object" && input !== null
                  ? (input as Record<string, unknown>)
                  : {};
              const name =
                typeof args.name === "string" && args.name.trim()
                  ? args.name.trim()
                  : undefined;
              const result = await manager.probe(name);
              return { content: JSON.stringify(result, null, 2) };
            }
          });
        });
      }
    }
  };
}
