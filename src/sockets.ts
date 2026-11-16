import type { Connection, ConnectionContext } from "agents/lifecycle";
import type { WebSocketMessage, WebSocketsOptions } from "agents/websockets";
import {
  ROOT_SESSION,
  type OpenCodeEventStream,
  type OpenCodeHarness,
  type OpenCodeSessionEvent,
  type OpenCodeSessionId
} from "agents/harness/opencode";
import type {
  ClientMessage,
  McpServerView,
  ModelRouterState,
  ServerMessage,
  SessionSnapshot
} from "./protocol";
import type { ModelRouterPatch } from "./model-router";
import type {
  DiagnosticsReport,
  VoiceCallCorrelationReport,
  VoiceCallDiagnosticInput
} from "./diagnostics";
import type {
  FactoryStateSnapshot,
  PublishProjectInput
} from "./factory";

export interface SessionModelRouterBridge {
  getState(): Promise<ModelRouterState>;
  updateState(patch: ModelRouterPatch): Promise<ModelRouterState>;
}

export interface SessionMcpBridge {
  list(): Promise<{ servers: Array<McpServerView> }>;
  add(name: string, url: string, authHeaderEnv?: string): Promise<void>;
  setEnabled(name: string, enabled: boolean): Promise<void>;
  remove(name: string): Promise<void>;
  probe?(name?: string): Promise<{ servers: Array<McpServerView> }>;
}

export interface SessionWorkspaceBridge {
  list(path: string): Promise<Array<{ name: string; path: string; isDirectory: boolean; size?: number }>>;
  read(path: string): Promise<{ content: string; size: number; modifiedAt: number }>;
  upload(name: string, bytes: Uint8Array): Promise<{ path: string; size: number }>;
}

export interface SessionDiagnosticsBridge {
  getReport(probeVoice?: boolean): Promise<DiagnosticsReport>;
  correlateVoice(payload: VoiceCallDiagnosticInput): Promise<{
    report: DiagnosticsReport;
    voiceCorrelation: VoiceCallCorrelationReport;
  }>;
  recordRpc?(operation: string, durationMs: number, ok: boolean, error?: string): void;
}

export interface SessionFactoryBridge {
  getState(): Promise<FactoryStateSnapshot>;
  publish(payload: PublishProjectInput): Promise<FactoryStateSnapshot>;
  activate(slug: string, version: number): Promise<FactoryStateSnapshot>;
  rollback(slug: string): Promise<FactoryStateSnapshot>;
  diff(slug: string, fromVersion?: number, toVersion?: number): Promise<FactoryStateSnapshot>;
  simulate(input: {
    slug: string;
    message: string;
    version?: number;
    compareWithVersion?: number;
  }): Promise<FactoryStateSnapshot>;
  runGates(slug?: string): Promise<FactoryStateSnapshot>;
  exportBundle(slug: string, version?: number): Promise<FactoryStateSnapshot>;
}

const MAX_ATTACHMENT_COUNT = 3;
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 4 * 1024 * 1024;

function normalizeWorkspacePath(value: string): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new Error("Invalid workspace path");
  }
  const segments = value.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments[0] !== "workspace" || segments.some((part) => part === "." || part === "..")) {
    throw new Error("Workspace paths must stay inside /workspace");
  }
  return "/" + segments.join("/");
}

function sanitizeAttachmentName(value: string): string {
  if (value.length > 255 || value.includes("\0")) {
    throw new Error("Attachment filenames must be 255 characters or fewer");
  }
  return value
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^\.+/, "")
    .slice(0, 96) || "attachment";
}

function decodeAttachment(value: string): Uint8Array {
  if (
    typeof value !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error("Invalid attachment encoding");
  }
  if (value.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) {
    throw new Error("Each attachment is limited to 2 MiB");
  }
  const decoded = atob(value);
  if (decoded.length > MAX_ATTACHMENT_BYTES) {
    throw new Error("Each attachment is limited to 2 MiB");
  }
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes;
}

const SESSION_TAG_PREFIX = "opencode-session:";
const SESSION_QUERY = "session";
/** A bound on one prompt; this example has no other quotas. */
const MAX_PROMPT_LENGTH = 100_000;
/** `WebSocket.OPEN`; the constant is not defined on every runtime's global. */
const OPEN = 1;

/**
 * Events after which the transcript has changed in a way the client should
 * see in full: a new input, a finished step or tool, the run starting, a
 * compaction. Deltas are forwarded as they are.
 */
const RESNAPSHOT = new Set<OpenCodeSessionEvent["type"]>([
  "operation_queued",
  "operation_withdrawn",
  "operation_start",
  "run_start",
  "message_end",
  "tool_start",
  "tool_end",
  "compaction_start",
  "transcript_reset"
]);

function sessionTag(session: OpenCodeSessionId): string {
  return `${SESSION_TAG_PREFIX}${session}`;
}

/** The `?session=` the socket asked for, or undefined if it is malformed. */
function sessionFromRequest(request: Request): OpenCodeSessionId | undefined {
  const session = new URL(request.url).searchParams.get(SESSION_QUERY);
  if (session === null || session === "") return ROOT_SESSION;
  return /^ses[A-Za-z0-9_]{1,64}$/.test(session) ? session : undefined;
}

/** The session a socket follows, or undefined if it asked for a bad one. */
function sessionOf(tags: readonly string[]): OpenCodeSessionId | undefined {
  const tag = tags.find((candidate) =>
    candidate.startsWith(SESSION_TAG_PREFIX)
  );
  return tag?.slice(SESSION_TAG_PREFIX.length);
}

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState !== OPEN) return;
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // The socket closed between the state check and the send.
  }
}

function parse(raw: WebSocketMessage): ClientMessage | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && "type" in value
      ? // SAFETY: the dispatcher checks `type` and rejects unknown commands;
        // each field it reads is checked where it is used.
        (value as ClientMessage)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * App glue: this app's session protocol over the `WebSockets` capability,
 * built only on the harness's public API.
 *
 * Each socket follows one session, picked by `?session=`. On connect it gets
 * a snapshot of the transcript. While a session runs, one watch on
 * `session.events()` fans the session's events out to every socket on it,
 * with a fresh snapshot after each change to the transcript. The watch stops
 * when the session is idle, so the object can hibernate between runs with
 * its sockets still open.
 */
export class OpenCodeSessionSockets {
  readonly #harness: OpenCodeHarness;
  readonly #getWebSockets: (tag?: string) => WebSocket[];
  readonly #modelRouter?: SessionModelRouterBridge;
  readonly #mcp?: SessionMcpBridge;
  readonly #workspace?: SessionWorkspaceBridge;
  readonly #diagnostics?: SessionDiagnosticsBridge;
  readonly #factory?: SessionFactoryBridge;
  /** One event stream per running session, or its opening. */
  readonly #watches = new Map<
    OpenCodeSessionId,
    Promise<OpenCodeEventStream | undefined>
  >();
  /** Sessions with a snapshot being sent, and whether another is due. */
  readonly #snapshots = new Map<OpenCodeSessionId, boolean>();

  constructor(
    harness: OpenCodeHarness,
    getWebSockets: (tag?: string) => WebSocket[],
    modelRouter?: SessionModelRouterBridge,
    mcp?: SessionMcpBridge,
    workspace?: SessionWorkspaceBridge,
    diagnostics?: SessionDiagnosticsBridge,
    factory?: SessionFactoryBridge
  ) {
    this.#harness = harness;
    this.#getWebSockets = getWebSockets;
    this.#modelRouter = modelRouter;
    this.#mcp = mcp;
    this.#workspace = workspace;
    this.#diagnostics = diagnostics;
    this.#factory = factory;
  }

  broadcastFactoryState(state: FactoryStateSnapshot): void {
    for (const socket of this.#getWebSockets()) {
      send(socket, { type: "factory_state", state });
    }
  }

  options(): WebSocketsOptions {
    return {
      getConnectionTags: (_connection, ctx) => {
        const session = sessionFromRequest(ctx.request);
        return session === undefined ? [] : [sessionTag(session)];
      },
      handlers: {
        onConnect: (connection, ctx) => this.#onConnect(connection, ctx),
        onMessage: (connection, message) => this.#onMessage(connection, message)
      }
    };
  }

  /**
   * Watch every running session that has sockets, after the object
   * restarts: watches live in memory, and a crashed run resumes on boot.
   */
  async reattach(): Promise<void> {
    if (this.#getWebSockets().length === 0) return;
    for (const { id, busy } of await this.#harness.sessions.list()) {
      if (this.#getWebSockets(sessionTag(id)).length === 0) continue;
      await this.#broadcastSnapshot(id);
      if (busy) this.#watch(id);
    }
  }

  async #onConnect(connection: Connection, ctx: ConnectionContext) {
    const session = sessionFromRequest(ctx.request);
    const sessions = await this.#harness.sessions.list();
    if (
      session === undefined ||
      !sessions.some((info) => info.id === session)
    ) {
      send(connection, {
        type: "error",
        code: "unknown_session",
        message: `Unknown session ${JSON.stringify(
          new URL(ctx.request.url).searchParams.get(SESSION_QUERY)
        )}`
      });
      // A close sent from onConnect, before the upgrade completes, does not
      // reach the client, so the client closes on this error instead. The
      // socket has no session tag, so it gets no session's events.
      return;
    }
    send(connection, { type: "hello", session });
    send(connection, { type: "sessions", sessions });
    const isWelcomeOnly = new URL(ctx.request.url).searchParams.get("welcome") === "1";
    if (this.#mcp) {
      try {
        send(connection, { type: "mcp_state", ...(await this.#mcp.list()) });
      } catch (error) {
        console.warn("Initial MCP state load failed on connect", error);
      }
    }
    if (this.#factory) {
      try {
        send(connection, { type: "factory_state", state: await this.#factory.getState() });
      } catch (error) {
        console.warn("Initial factory state load failed on connect", error);
      }
    }
    if (this.#workspace) {
      try {
        const path = "/workspace";
        send(connection, { type: "workspace_files", path, entries: await this.#workspace.list(path) });
      } catch (error) {
        console.warn("Initial workspace file list failed on connect", error);
      }
    }
    if (this.#modelRouter) {
      try {
        const routerState = await this.#modelRouter.getState();
        if (!isWelcomeOnly) {
          await this.#harness.session(session).setModel(routerState.activeModel);
        }
        send(connection, { type: "model_router", ...routerState });
      } catch (error) {
        console.warn("Initial model router sync failed on connect", error);
      }
    }
    if (this.#diagnostics) {
      try {
        const report = await this.#diagnostics.getReport(false);
        send(connection, { type: "diagnostics_state", report });
      } catch (error) {
        console.warn("Initial diagnostics report failed on connect", error);
      }
    }
    // The welcome connection loads navigation metadata only. Do not restore
    // the root transcript until the user explicitly chooses a chat.
    if (isWelcomeOnly) return;
    const snapshot = await this.#snapshot(session);
    send(connection, { type: "snapshot", ...snapshot });
    if (snapshot.busy) this.#watch(session);
  }

  async #onMessage(connection: Connection, raw: WebSocketMessage) {
    const message = parse(raw);
    if (message === undefined) {
      send(connection, { type: "error", message: "Malformed message" });
      return;
    }
    const session = sessionOf(connection.tags);
    if (session === undefined) {
      send(connection, {
        type: "error",
        code: "unknown_session",
        message: "This socket has no session"
      });
      return;
    }
    const start = performance.now();
    try {
      const result = await this.#dispatch(connection, session, message);
      this.#diagnostics?.recordRpc?.(
        `ws:${message.type}`,
        performance.now() - start,
        true
      );
      if (message.id !== undefined) {
        send(connection, { type: "result", id: message.id, result });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#diagnostics?.recordRpc?.(
        `ws:${message.type}`,
        performance.now() - start,
        false,
        msg
      );
      send(connection, {
        type: "error",
        ...(message.id === undefined ? {} : { id: message.id }),
        message: msg
      });
    }
  }

  async #dispatch(
    connection: Connection,
    session: OpenCodeSessionId,
    message: ClientMessage
  ): Promise<unknown> {
    const handle = this.#harness.session(session);
    switch (message.type) {
      case "submit": {
        if (typeof message.text !== "string") {
          throw new Error("Message text must be a string");
        }
        const attachments = message.attachments ?? [];
        if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENT_COUNT) {
          throw new Error("Attach up to 3 files per message");
        }
        if (attachments.length > 0 && !this.#workspace) {
          throw new Error("Workspace file storage is unavailable");
        }
        let totalAttachmentBytes = 0;
        const decodedAttachments: Array<{ name: string; bytes: Uint8Array }> = [];
        const uploaded: Array<{ name: string; path: string; size: number }> = [];
        for (const attachment of attachments) {
          if (!attachment || typeof attachment.name !== "string" || typeof attachment.contentBase64 !== "string") {
            throw new Error("Invalid attachment");
          }
          const bytes = decodeAttachment(attachment.contentBase64);
          totalAttachmentBytes += bytes.byteLength;
          if (totalAttachmentBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
            throw new Error("Total attachments are limited to 4 MiB per message");
          }
          decodedAttachments.push({ name: sanitizeAttachmentName(attachment.name), bytes });
        }
        for (const attachment of decodedAttachments) {
          const saved = await this.#workspace!.upload(attachment.name, attachment.bytes);
          uploaded.push({ name: attachment.name, ...saved });
        }
        const attachmentContext = uploaded.length
          ? [
              "",
              "Files attached by the user and saved in the workspace:",
              ...uploaded.map((file) => `- ${file.name} (${file.size} bytes): ${file.path}`),
              "Read these files with the workspace read tool as needed."
            ].join("\n")
          : "";
        const submittedText = (message.text.trim() || "Please inspect the attached files.") + attachmentContext;
        if (submittedText.length > MAX_PROMPT_LENGTH) {
          throw new Error(
            `Prompts are limited to ${MAX_PROMPT_LENGTH.toLocaleString()} characters`
          );
        }
        this.#watch(session);
        const receipt = await handle.submit(submittedText, {
          whenBusy: message.whenBusy === "steer" ? "steer" : "followUp"
        });
        await this.#broadcastSnapshot(session);
        // Once the operation settles, send the final transcript and stop
        // watching if nothing else is running. This holds even if the watch
        // attached after the run's last event.
        void handle
          .wait(receipt.operationId)
          .then(() => this.#settle(session))
          .catch((error: unknown) => {
            console.warn("OpenCode wait failed", error);
          });
        return receipt;
      }
      case "abort":
        await handle.abort();
        await this.#settle(session);
        return true;
      case "create": {
        const created = await this.#harness.sessions.create();
        const sessions = await this.#harness.sessions.list();
        for (const socket of this.#getWebSockets()) {
          send(socket, { type: "sessions", sessions });
        }
        return { session: created.id };
      }
      case "mcp_list": {
        if (!this.#mcp) throw new Error("MCP manager is not configured");
        const state = await this.#mcp.list();
        send(connection, { type: "mcp_state", ...state });
        return state;
      }
      case "workspace_list": {
        if (!this.#workspace) throw new Error("Workspace browser is not configured");
        const path = normalizeWorkspacePath(message.path);
        const entries = await this.#workspace.list(path);
        send(connection, { type: "workspace_files", path, entries });
        return { path, entries };
      }
      case "workspace_read": {
        if (!this.#workspace) throw new Error("Workspace browser is not configured");
        const path = normalizeWorkspacePath(message.path);
        const file = await this.#workspace.read(path);
        send(connection, { type: "workspace_file", path, ...file });
        return { path, size: file.size };
      }
      case "mcp_add": {
        if (!this.#mcp) throw new Error("MCP manager is not configured");
        if (typeof message.name !== "string" || typeof message.url !== "string") {
          throw new Error("MCP server name and URL are required");
        }
        await this.#mcp.add(
          message.name,
          message.url,
          typeof message.authHeaderEnv === "string" ? message.authHeaderEnv : undefined
        );
        const state = await this.#mcp.list();
        for (const socket of this.#getWebSockets()) send(socket, { type: "mcp_state", ...state });
        return state;
      }
      case "mcp_set_enabled": {
        if (!this.#mcp) throw new Error("MCP manager is not configured");
        if (typeof message.name !== "string" || typeof message.enabled !== "boolean") {
          throw new Error("MCP server name and enabled state are required");
        }
        await this.#mcp.setEnabled(message.name, message.enabled);
        const state = await this.#mcp.list();
        for (const socket of this.#getWebSockets()) send(socket, { type: "mcp_state", ...state });
        return state;
      }
      case "mcp_remove": {
        if (!this.#mcp) throw new Error("MCP manager is not configured");
        if (typeof message.name !== "string") throw new Error("MCP server name is required");
        await this.#mcp.remove(message.name);
        const state = await this.#mcp.list();
        for (const socket of this.#getWebSockets()) send(socket, { type: "mcp_state", ...state });
        return state;
      }
      case "mcp_probe": {
        if (!this.#mcp?.probe) throw new Error("MCP probe is not configured");
        const state = await this.#mcp.probe(
          typeof message.name === "string" ? message.name : undefined
        );
        for (const socket of this.#getWebSockets()) send(socket, { type: "mcp_state", ...state });
        if (this.#diagnostics) {
          const report = await this.#diagnostics.getReport(false);
          for (const socket of this.#getWebSockets()) {
            send(socket, { type: "diagnostics_state", report });
          }
        }
        return state;
      }
      case "diagnostics_get": {
        if (!this.#diagnostics) throw new Error("Diagnostics engine is not configured");
        const report = await this.#diagnostics.getReport(Boolean(message.probeVoice));
        send(connection, { type: "diagnostics_state", report });
        return report;
      }
      case "voice_correlate": {
        if (!this.#diagnostics) throw new Error("Diagnostics engine is not configured");
        const { report, voiceCorrelation } = await this.#diagnostics.correlateVoice(
          message.payload ?? {}
        );
        send(connection, { type: "diagnostics_state", report, voiceCorrelation });
        return { report, voiceCorrelation };
      }
      case "factory_get": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.getState();
        send(connection, { type: "factory_state", state });
        return state;
      }
      case "factory_publish": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.publish(message.payload);
        this.broadcastFactoryState(state);
        if (this.#workspace) {
          const entries = await this.#workspace.list("/workspace");
          for (const socket of this.#getWebSockets()) {
            send(socket, { type: "workspace_files", path: "/workspace", entries });
          }
        }
        return state;
      }
      case "factory_activate": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.activate(message.slug, Number(message.version));
        this.broadcastFactoryState(state);
        return state;
      }
      case "factory_rollback": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.rollback(message.slug);
        this.broadcastFactoryState(state);
        return state;
      }
      case "factory_diff": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.diff(
          message.slug,
          message.fromVersion,
          message.toVersion
        );
        this.broadcastFactoryState(state);
        return state;
      }
      case "factory_simulate": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.simulate({
          slug: message.slug,
          message: message.message,
          ...(typeof message.version === "number" ? { version: message.version } : {}),
          ...(typeof message.compareWithVersion === "number"
            ? { compareWithVersion: message.compareWithVersion }
            : {})
        });
        this.broadcastFactoryState(state);
        return state;
      }
      case "factory_run_gates": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.runGates(message.slug);
        this.broadcastFactoryState(state);
        return state;
      }
      case "factory_export": {
        if (!this.#factory) throw new Error("Factory engine is not configured");
        const state = await this.#factory.exportBundle(message.slug, message.version);
        this.broadcastFactoryState(state);
        return state;
      }
      case "resync":
        if (this.#modelRouter) {
          send(connection, {
            type: "model_router",
            ...(await this.#modelRouter.getState())
          });
        }
        send(connection, {
          type: "snapshot",
          ...(await this.#snapshot(session))
        });
        return null;
      case "set_model_policy": {
        if (!this.#modelRouter) {
          throw new Error("Model router is not configured");
        }
        const nextState = await this.#modelRouter.updateState({
          policy: message.policy,
          selected: message.selected,
          paidModelsApproved: message.paidModelsApproved
        });
        await handle.setModel(nextState.activeModel);
        for (const socket of this.#getWebSockets()) {
          send(socket, { type: "model_router", ...nextState });
        }
        return nextState;
      }
      default:
        throw new Error(
          `Unknown message type ${JSON.stringify((message as { type: unknown }).type)}`
        );
    }
  }

  async #snapshot(session: OpenCodeSessionId): Promise<SessionSnapshot> {
    const handle = this.#harness.session(session);
    const [messages, busy, pending] = await Promise.all([
      handle.history(),
      handle.busy(),
      this.#harness.pending({ session })
    ]);
    return { session, messages, busy, pending };
  }

  /** Send every socket on the session a snapshot, one at a time. */
  async #broadcastSnapshot(session: OpenCodeSessionId): Promise<void> {
    if (this.#snapshots.has(session)) {
      this.#snapshots.set(session, true);
      return;
    }
    this.#snapshots.set(session, false);
    try {
      do {
        this.#snapshots.set(session, false);
        const snapshot = await this.#snapshot(session);
        for (const socket of this.#getWebSockets(sessionTag(session))) {
          send(socket, { type: "snapshot", ...snapshot });
        }
      } while (this.#snapshots.get(session) === true);
    } finally {
      this.#snapshots.delete(session);
    }
  }

  /** Final snapshot, and stop the watch if the session is idle. */
  async #settle(session: OpenCodeSessionId): Promise<void> {
    await this.#broadcastSnapshot(session);
    // Busy flags, and the title OpenCode generates after the first run.
    const sessions = await this.#harness.sessions.list();
    for (const socket of this.#getWebSockets()) {
      send(socket, { type: "sessions", sessions });
    }
    if (!(await this.#harness.session(session).busy())) {
      await this.#unwatch(session);
    }
  }

  /** Watch the session's events until it is idle. Idempotent. */
  #watch(session: OpenCodeSessionId): void {
    if (this.#watches.has(session)) return;
    const opening = this.#harness
      .session(session)
      .events()
      .then((stream) => {
        stream.start((events) => void this.#onEvents(session, events));
        return stream;
      })
      .catch((error: unknown) => {
        console.warn("OpenCode event watch failed to open", error);
        if (this.#watches.get(session) === opening) {
          this.#watches.delete(session);
        }
        return undefined;
      });
    this.#watches.set(session, opening);
  }

  async #unwatch(session: OpenCodeSessionId): Promise<void> {
    const opening = this.#watches.get(session);
    if (opening === undefined) return;
    this.#watches.delete(session);
    await (await opening)?.stop();
  }

  async #onEvents(
    session: OpenCodeSessionId,
    events: readonly OpenCodeSessionEvent[]
  ): Promise<void> {
    for (const event of events) {
      for (const socket of this.#getWebSockets(sessionTag(session))) {
        send(socket, { type: "event", event });
      }
    }
    try {
      if (this.#getWebSockets(sessionTag(session)).length === 0) {
        await this.#unwatch(session);
      } else if (events.some((event) => event.type === "run_end")) {
        await this.#settle(session);
      } else if (events.some((event) => RESNAPSHOT.has(event.type))) {
        await this.#broadcastSnapshot(session);
      } else if (events.some((event) => event.type === "fault")) {
        // The stream may have ended: open a new one if the session runs.
        await this.#unwatch(session);
        if (await this.#harness.session(session).busy()) this.#watch(session);
      }
    } catch (error) {
      console.warn("OpenCode event handling failed", error);
    }
  }
}
