import type {
  OpenCodeMessage,
  OpenCodePendingOperation,
  OpenCodeSessionInfo
} from "agents/harness/opencode";
import { useAgent } from "agents/react";
import { useCallback, useState } from "react";
import type {
  ClientMessage,
  FactoryStateSnapshot,
  McpServerView,
  ModelRouterState,
  PublishProjectInput,
  ServerMessage
} from "./protocol";
import type { ModelRouterPatch } from "./model-router";
import type {
  DiagnosticsReport,
  VoiceCallCorrelationReport,
  VoiceCallDiagnosticInput
} from "./diagnostics";

export type ConnectionStatus = "connecting" | "open" | "closed";

/**
 * Text streamed into an assistant message, by OpenCode's ordinal. Text and
 * reasoning parts are numbered separately. OpenCode saves a part to the
 * transcript when it starts, empty, and fills it in when it ends, so until
 * the message completes the live text for an ordinal can be ahead of the
 * saved one.
 */
export type LiveText = {
  readonly text: Readonly<Record<number, string>>;
  readonly reasoning: Readonly<Record<number, string>>;
};

const NO_LIVE_TEXT: LiveText = { text: {}, reasoning: {} };

type Kind = "text" | "reasoning";

/** The saved text of each part of a kind, in ordinal order. */
function savedTexts(
  message: OpenCodeMessage | undefined,
  kind: Kind
): string[] {
  if (message?.type !== "assistant") return [];
  return message.content.flatMap((part) =>
    part.type === kind ? [part.text] : []
  );
}

/**
 * The text to show for each part of a kind, in ordinal order: the saved
 * text, or the live text where it has got further, plus live parts the
 * snapshot does not have yet.
 */
export function partTexts(
  live: LiveText | undefined,
  message: OpenCodeMessage | undefined,
  kind: Kind
): string[] {
  const saved = savedTexts(message, kind);
  const streamed = live?.[kind] ?? {};
  const count = Math.max(
    saved.length,
    ...Object.keys(streamed).map((ordinal) => Number(ordinal) + 1)
  );
  return Array.from({ length: count }, (_, ordinal) => {
    const fromSnapshot = saved[ordinal] ?? "";
    const fromLive = streamed[ordinal] ?? "";
    return fromLive.length > fromSnapshot.length ? fromLive : fromSnapshot;
  });
}

type State = {
  readonly status: ConnectionStatus;
  readonly messages: readonly OpenCodeMessage[];
  readonly busy: boolean;
  readonly pending: readonly OpenCodePendingOperation[];
  readonly sessions: readonly OpenCodeSessionInfo[];
  readonly modelRouter: ModelRouterState | undefined;
  readonly mcpServers: readonly McpServerView[];
  readonly diagnostics: DiagnosticsReport | undefined;
  readonly voiceCorrelation: VoiceCallCorrelationReport | undefined;
  readonly factoryState: FactoryStateSnapshot | undefined;
  readonly workspaceEntries: readonly { name: string; path: string; isDirectory: boolean; size?: number }[];
  readonly workspacePath: string;
  readonly workspaceFile: { path: string; content: string; size: number; modifiedAt: number } | undefined;
  /** Live deltas by assistant message id, until a snapshot catches up. */
  readonly live: Readonly<Record<string, LiveText>>;
  readonly error: string | undefined;
};

const INITIAL_STATE: State = {
  status: "connecting",
  messages: [],
  busy: false,
  pending: [],
  sessions: [],
  modelRouter: undefined,
  mcpServers: [],
  diagnostics: undefined,
  voiceCorrelation: undefined,
  factoryState: undefined,
  workspaceEntries: [],
  workspacePath: "/workspace",
  workspaceFile: undefined,
  live: {},
  error: undefined
};

/** Drop live text a snapshot has caught up with. */
function prune(
  live: State["live"],
  messages: readonly OpenCodeMessage[]
): State["live"] {
  const next: Record<string, LiveText> = {};
  for (const [id, text] of Object.entries(live)) {
    const message = messages.find((candidate) => candidate.id === id);
    if (message?.type === "assistant" && message.time.completed !== undefined) {
      continue;
    }
    const keep = (kind: Kind) => {
      const saved = savedTexts(message, kind);
      return Object.fromEntries(
        Object.entries(text[kind]).filter(
          ([ordinal, value]) =>
            value.length > (saved[Number(ordinal)] ?? "").length
        )
      );
    };
    next[id] = { text: keep("text"), reasoning: keep("reasoning") };
  }
  return next;
}

/**
 * One OpenCode session over this app's WebSocket protocol, connected with
 * `useAgent`. Snapshots replace the transcript; text and reasoning deltas
 * stream into the assistant message they belong to until
 * the next snapshot has them.
 */
export function useOpenCodeSession(
  object: string,
  session: string,
  /** Called when the server does not know the session, such as a stale id. */
  onUnknownSession: () => void
) {
  const [state, setState] = useState<State>(INITIAL_STATE);
  // Another object or session starts from a clean slate.
  const [stateKey, setStateKey] = useState({ object, session });
  if (stateKey.object !== object || stateKey.session !== session) {
    setStateKey({ object, session });
    setState(INITIAL_STATE);
  }

  const agent = useAgent({
    agent: "open-code-agent",
    name: object,
    query: session ? { session } : { session: "", welcome: "1" },
    onOpen: () => setState((current) => ({ ...current, status: "open" })),
    onClose: () => setState((current) => ({ ...current, status: "closed" })),
    onMessage: (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      switch (message.type) {
        case "sessions":
          setState((current) => ({ ...current, sessions: message.sessions }));
          return;
        case "mcp_state":
          setState((current) => ({ ...current, mcpServers: message.servers }));
          return;
        case "diagnostics_state":
          setState((current) => ({
            ...current,
            diagnostics: message.report,
            ...(message.voiceCorrelation
              ? { voiceCorrelation: message.voiceCorrelation }
              : {})
          }));
          return;
        case "factory_state":
          setState((current) => ({
            ...current,
            factoryState: message.state,
            error: undefined
          }));
          return;
        case "workspace_files":
          setState((current) => ({
            ...current,
            workspacePath: message.path,
            workspaceEntries: message.entries,
            error: undefined
          }));
          return;
        case "workspace_file":
          setState((current) => ({
            ...current,
            workspaceFile: {
              path: message.path,
              content: message.content,
              size: message.size,
              modifiedAt: message.modifiedAt
            },
            error: undefined
          }));
          return;
        case "model_router":
          setState((current) => ({
            ...current,
            modelRouter: {
              config: message.config,
              activeSelection: message.activeSelection,
              activeModel: message.activeModel
            }
          }));
          return;
        case "snapshot":
          if (message.session !== session) return;
          setState((current) => ({
            ...current,
            messages: message.messages,
            // Queued work starts as soon as the current run ends: keep
            // showing the session as busy between the two.
            busy: message.busy || message.pending.length > 0,
            pending: message.pending,
            live: prune(current.live, message.messages)
          }));
          return;
        case "event": {
          const { event: update } = message;
          if (
            update.type !== "text_delta" &&
            update.type !== "reasoning_delta"
          ) {
            return;
          }
          const { messageId: id, ordinal, delta } = update;
          const kind = update.type === "text_delta" ? "text" : "reasoning";
          setState((current) => {
            const previous = current.live[id] ?? NO_LIVE_TEXT;
            return {
              ...current,
              busy: true,
              live: {
                ...current.live,
                [id]: {
                  ...previous,
                  [kind]: {
                    ...previous[kind],
                    [ordinal]: (previous[kind][ordinal] ?? "") + delta
                  }
                }
              }
            };
          });
          return;
        }
        case "error":
          if (message.code === "unknown_session") {
            onUnknownSession();
            return;
          }
          setState((current) => ({ ...current, error: message.message }));
          return;
        default:
          return;
      }
    }
  });

  const send = useCallback(
    (message: ClientMessage) => {
      if (agent.readyState === WebSocket.OPEN) {
        agent.send(JSON.stringify(message));
      }
    },
    [agent]
  );

  /** Idle: starts a run. Busy: queued as a follow-up, or steers the run. */
  const submit = useCallback(
    (
      text: string,
      whenBusy: "followUp" | "steer" = "followUp",
      attachments?: readonly { name: string; contentBase64: string }[]
    ) => {
      setState((current) => ({ ...current, error: undefined }));
      send({
        type: "submit",
        id: crypto.randomUUID(),
        text,
        whenBusy,
        ...(attachments ? { attachments } : {})
      });
    },
    [send]
  );

  const manageMcp = useCallback(
    (
      message: Extract<
        ClientMessage,
        { type: "mcp_list" | "mcp_add" | "mcp_set_enabled" | "mcp_remove" | "mcp_probe" }
      >
    ) => send({ ...message, id: crypto.randomUUID() }),
    [send]
  );

  const refreshDiagnostics = useCallback(
    (probeVoice = false) =>
      send({ type: "diagnostics_get", id: crypto.randomUUID(), probeVoice }),
    [send]
  );

  const correlateVoiceCall = useCallback(
    (payload: VoiceCallDiagnosticInput) =>
      send({ type: "voice_correlate", id: crypto.randomUUID(), payload }),
    [send]
  );

  const browseWorkspace = useCallback(
    (path = "/workspace") => send({ type: "workspace_list", id: crypto.randomUUID(), path }),
    [send]
  );

  const openWorkspaceFile = useCallback(
    (path: string) => send({ type: "workspace_read", id: crypto.randomUUID(), path }),
    [send]
  );

  const refreshFactory = useCallback(
    () => send({ type: "factory_get", id: crypto.randomUUID() }),
    [send]
  );

  const publishFactoryProject = useCallback(
    (payload: PublishProjectInput) =>
      send({ type: "factory_publish", id: crypto.randomUUID(), payload }),
    [send]
  );

  const activateFactoryVersion = useCallback(
    (slug: string, version: number) =>
      send({ type: "factory_activate", id: crypto.randomUUID(), slug, version }),
    [send]
  );

  const rollbackFactoryProject = useCallback(
    (slug: string) =>
      send({ type: "factory_rollback", id: crypto.randomUUID(), slug }),
    [send]
  );

  const diffFactoryVersions = useCallback(
    (slug: string, fromVersion?: number, toVersion?: number) =>
      send({
        type: "factory_diff",
        id: crypto.randomUUID(),
        slug,
        ...(fromVersion !== undefined ? { fromVersion } : {}),
        ...(toVersion !== undefined ? { toVersion } : {})
      }),
    [send]
  );

  const simulateFactoryTurn = useCallback(
    (input: {
      slug: string;
      message: string;
      version?: number;
      compareWithVersion?: number;
    }) =>
      send({
        type: "factory_simulate",
        id: crypto.randomUUID(),
        ...input
      }),
    [send]
  );

  const runFactoryGates = useCallback(
    (slug?: string) =>
      send({
        type: "factory_run_gates",
        id: crypto.randomUUID(),
        ...(slug ? { slug } : {})
      }),
    [send]
  );

  const exportFactoryBundle = useCallback(
    (slug: string, version?: number) =>
      send({
        type: "factory_export",
        id: crypto.randomUUID(),
        slug,
        ...(version !== undefined ? { version } : {})
      }),
    [send]
  );

  const abort = useCallback(
    () => send({ type: "abort", id: crypto.randomUUID() }),
    [send]
  );

  const setModelPolicy = useCallback(
    (patch: ModelRouterPatch) => {
      setState((current) => ({ ...current, error: undefined }));
      send({
        type: "set_model_policy",
        id: crypto.randomUUID(),
        ...patch
      });
    },
    [send]
  );

  /**
   * Create a session; resolves with its id once the server answers, and
   * rejects if the socket closes first or no answer comes in 30 seconds.
   */
  const create = useCallback(
    () =>
      new Promise<string>((resolve, reject) => {
        const id = crypto.randomUUID();
        const done = () => {
          clearTimeout(timer);
          agent.removeEventListener("message", onMessage);
          agent.removeEventListener("close", onClose);
        };
        const onClose = () => {
          done();
          reject(
            new Error("The connection closed before the session was created")
          );
        };
        const onMessage = (event: MessageEvent) => {
          let message: ServerMessage;
          try {
            message = JSON.parse(String(event.data)) as ServerMessage;
          } catch {
            return;
          }
          if (!("id" in message) || message.id !== id) return;
          done();
          if (message.type === "error") reject(new Error(message.message));
          else if (message.type === "result") {
            resolve((message.result as { session: string }).session);
          }
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error("Creating the session timed out"));
        }, 30_000);
        agent.addEventListener("message", onMessage);
        agent.addEventListener("close", onClose);
        send({ type: "create", id });
      }),
    [agent, send]
  );

  /** Show an error from an action the server never answered. */
  const fail = useCallback((error: unknown) => {
    setState((current) => ({
      ...current,
      error: error instanceof Error ? error.message : String(error)
    }));
  }, []);

  const clearError = useCallback(() => {
    setState((current) => ({ ...current, error: undefined }));
  }, []);

  return {
    ...state,
    submit,
    abort,
    create,
    setModelPolicy,
    manageMcp,
    refreshDiagnostics,
    correlateVoiceCall,
    browseWorkspace,
    openWorkspaceFile,
    refreshFactory,
    publishFactoryProject,
    activateFactoryVersion,
    rollbackFactoryProject,
    diffFactoryVersions,
    simulateFactoryTurn,
    runFactoryGates,
    exportFactoryBundle,
    fail,
    clearError
  };
}
