import type { Plugin } from "@opencode/plugin";

type StoredMcpServer = {
  name: string;
  url: string;
  enabled: boolean;
};

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
};

type McpEditor = {
  list(): readonly (readonly [string, unknown])[];
  set(name: string, config: { type: "remote"; url: string; disabled?: boolean }): void;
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

function validateServer(name: string, url: string): StoredMcpServer {
  const normalizedName = name.trim().toLowerCase();
  if (!NAME_PATTERN.test(normalizedName)) {
    throw new Error("Server name must be 2–40 characters: lowercase letters, numbers, and hyphens; it must start with a letter.");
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
  const isIpv4Literal = host.split(".").length === 4 && host.split(".").every((part) => part.length > 0 && [...part].every((char) => char >= "0" && char <= "9"));
  if (host.startsWith("[") || isIpv4Literal || parsed.username || parsed.password) {
    throw new Error("Use a public DNS hostname without embedded credentials for a remote MCP server.");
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
    throw new Error("Local and private network addresses cannot be used as remote MCP servers.");
  }
  parsed.hash = "";
  return { name: normalizedName, url: parsed.toString(), enabled: true };
}

export class MizanMcpManager {
  #storage: Storage;
  #servers: Record<string, StoredMcpServer> = {};
  #api: McpApi | undefined;

  constructor(storage: Storage) {
    this.#storage = storage;
  }

  async initialize(api: McpApi): Promise<void> {
    this.#api = api;
    this.#servers = (await this.#storage.get<Record<string, StoredMcpServer>>(STORAGE_KEY)) ?? {};
    await api.transform((editor) => {
      for (const server of Object.values(this.#servers)) {
        editor.set(`${CONFIG_PREFIX}${server.name}`, {
          type: "remote",
          url: server.url,
          disabled: !server.enabled
        });
      }
    });
  }

  async list(): Promise<{ servers: Array<StoredMcpServer & { status?: string }> }> {
    const api = this.#requireApi();
    const result = await api.list() as { data?: Array<{ name?: string; state?: { status?: string } }> };
    const statuses = new Map(
      (result.data ?? []).map((item) => [item.name ?? "", item.state?.status ?? "unknown"])
    );
    return {
      servers: Object.values(this.#servers).map((server) => ({
        ...server,
        status: statuses.get(`${CONFIG_PREFIX}${server.name}`) ?? (server.enabled ? "starting" : "disabled")
      }))
    };
  }

  async add(name: string, url: string): Promise<void> {
    const server = validateServer(name, url);
    if (this.#servers[server.name]) throw new Error("A server with this name already exists.");
    this.#servers = { ...this.#servers, [server.name]: server };
    await this.#persistAndReload();
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const current = this.#servers[name];
    if (!current) throw new Error("MCP server not found.");
    this.#servers = { ...this.#servers, [name]: { ...current, enabled } };
    await this.#persistAndReload();
  }

  async remove(name: string): Promise<void> {
    if (!this.#servers[name]) throw new Error("MCP server not found.");
    const next = { ...this.#servers };
    delete next[name];
    this.#servers = next;
    await this.#persistAndReload();
  }

  #requireApi(): McpApi {
    if (!this.#api) throw new Error("MCP manager is not ready.");
    return this.#api;
  }

  async #persistAndReload(): Promise<void> {
    await this.#storage.put(STORAGE_KEY, this.#servers);
    const api = this.#requireApi();
    await api.transform((editor) => {
      for (const [name, server] of Object.entries(this.#servers)) {
        editor.set(`${CONFIG_PREFIX}${name}`, {
          type: "remote",
          url: server.url,
          disabled: !server.enabled
        });
      }
      for (const [name] of editor.list()) {
        if (name.startsWith(CONFIG_PREFIX) && !this.#servers[name.slice(CONFIG_PREFIX.length)]) editor.remove(name);
      }
    });
    await api.reload();
  }
}

export function createMizanMcpPlugin(manager: MizanMcpManager): Plugin.Plugin {
  return {
    id: "mizan.remote-mcp",
    async setup(ctx) {
      await manager.initialize(ctx.mcp as unknown as McpApi);
    }
  };
}
