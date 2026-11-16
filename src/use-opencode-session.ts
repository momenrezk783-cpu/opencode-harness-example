import type { PermissionRequest } from "./permission-requests";
import type { QuestionForm } from "./questions";
import type {
  OpenCodeMessage,
  OpenCodePendingOperation,
  OpenCodeSessionInfo
} from "agents/harness/opencode";
import { useAgent } from "agents/react";
import { useCallback, useEffect, useState } from "react";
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
  readonly permissions: readonly PermissionRequest[];
  readonly compacting: boolean;
  readonly compactStatus: string;
  readonly questions: readonly QuestionForm[];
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
  readonly factoryStatus: string;
  readonly subagentTasks: readonly import("./protocol").SubagentTaskView[];
  readonly workspaceEntries: readonly { name: string; path: string; isDirectory: boolean; size?: number }[];
  readonly workspacePath: string;
  readonly transferStatus: string;
  readonly workspaceFile: { path: string; content: string; size: number; modifiedAt: number } | undefined;
  /** Live deltas by assistant message id, until a snapshot catches up. */
  readonly live: Readonly<Record<string, LiveText>>;
  readonly error: string | undefined;
};

const INITIAL_STATE: State = {
  permissions: [],
  compacting: false,
  compactStatus: "",
  questions: [],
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
  factoryStatus: "",
  subagentTasks: [],
  workspaceEntries: [],
  workspacePath: "/workspace",
  transferStatus: "",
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
    onClose: () => setState((current) => ({ ...current, status: "closed", compacting:false, compactStatus:current.compacting ? "انقطع الاتصال أثناء التلخيص؛ تحقق من النتيجة بعد إعادة الاتصال." : current.compactStatus })),
    onMessage: (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      switch (message.type) {
        case "permissions_state":
          if(message.session === session) setState((current) => ({...current,permissions:message.permissions}));
          return;
        case "compact_state":
          if (message.session === session) setState((current) => ({...current, compacting:message.status === "running", compactStatus:message.status === "running" ? "جاري تلخيص المحادثة…" : message.status === "completed" ? "تم تلخيص سياق المحادثة؛ الرسائل محفوظة في السجل." : "تعذر التلخيص؛ الرسائل والسياق كما هما."}));
          return;
        case "questions_state":
          if (message.session === session) setState((current) => ({ ...current, questions: message.questions }));
          return;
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
            factoryStatus:
              current.factoryStatus && current.factoryStatus.endsWith("…")
                ? `${current.factoryStatus.replace(/…$/, "")} — completed (${message.state.projects.length} projects synced in /workspace/projects/*)`
                : current.factoryStatus ||
                  `Factory synced: ${message.state.projects.length} active projects in /workspace/projects/*`,
            error: undefined
          }));
          return;
        case "subagents_state":
          setState((current) => ({ ...current, subagentTasks: message.tasks }));
          return;
        case "workspace_downloaded": {
          const bytes = Uint8Array.from(atob(message.contentBase64), (character) => character.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([bytes], {type:"application/octet-stream"}));
          const link = document.createElement("a"); link.href = url; link.download = message.name; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          setState((current) => ({...current, transferStatus:`تم تنزيل ${message.name}`}));
          return;
        }
        case "workspace_transfer_status":
          setState((current) => ({...current, transferStatus:message.message}));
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
      } else {
        setState((current) => ({
          ...current,
          error: "Connection to Mizan Agent is still opening — please wait a second and try again."
        }));
      }
    },
    [agent]
  );

  useEffect(() => {
    if (state.status !== "open") return;
    if (!state.busy) { setState((current) => current.questions.length || current.permissions.length ? {...current, questions: [], permissions: []} : current); return; }
    const poll = () => {send({ type: "questions_list" });send({type:"permissions_list"});};
    poll();
    const timer = setInterval(poll, 2500);
    return () => clearInterval(timer);
  }, [state.status, state.busy, session, send]);
  const compact = useCallback(() => {
    setState((current) => ({...current, compacting:true, compactStatus:"جاري تلخيص المحادثة…"}));
    send({type:"compact",id:crypto.randomUUID()});
  }, [send]);
  const replyPermission = useCallback((requestId:string,decision:"once"|"reject") => {
    send({type:"permission_reply",id:crypto.randomUUID(),requestId,decision});
  }, [send]);
  const replyQuestion = useCallback((formId:string, answer:Record<string,string|string[]>) => {
    send({type:"question_reply",id:crypto.randomUUID(),formId,answer});
  }, [send]);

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

  const uploadWorkspaceFile = useCallback((directory:string,name:string,contentBase64:string) => send({type:"workspace_upload",id:crypto.randomUUID(),directory,name,contentBase64}),[send]);
  const downloadWorkspaceFile = useCallback((path:string) => send({type:"workspace_download",id:crypto.randomUUID(),path}),[send]);

  const openWorkspaceFile = useCallback(
    (path: string) => send({ type: "workspace_read", id: crypto.randomUUID(), path }),
    [send]
  );

  const refreshFactory = useCallback(() => {
    setState((current) => ({
      ...current,
      factoryStatus: "Syncing Factory projects and /workspace/projects/*…"
    }));
    send({ type: "factory_get", id: crypto.randomUUID() });
  }, [send]);

  const publishFactoryProject = useCallback(
    (payload: PublishProjectInput) => {
      setState((current) => ({
        ...current,
        factoryStatus: `Publishing new immutable version for "${payload.slug}" and writing /workspace/projects/${payload.slug}/manifest.json…`
      }));
      send({ type: "factory_publish", id: crypto.randomUUID(), payload });
    },
    [send]
  );

  const activateFactoryVersion = useCallback(
    (slug: string, version: number) => {
      setState((current) => ({
        ...current,
        factoryStatus: `Activating ${slug} @ v${version} and syncing /workspace/projects/${slug}/…`
      }));
      send({ type: "factory_activate", id: crypto.randomUUID(), slug, version });
    },
    [send]
  );

  const rollbackFactoryProject = useCallback(
    (slug: string) => {
      setState((current) => ({
        ...current,
        factoryStatus: `Rolling back ${slug} to previous immutable version…`
      }));
      send({ type: "factory_rollback", id: crypto.randomUUID(), slug });
    },
    [send]
  );

  const diffFactoryVersions = useCallback(
    (slug: string, fromVersion?: number, toVersion?: number) => {
      setState((current) => ({
        ...current,
        factoryStatus: `Computing unified diff for ${slug}…`
      }));
      send({
        type: "factory_diff",
        id: crypto.randomUUID(),
        slug,
        ...(fromVersion !== undefined ? { fromVersion } : {}),
        ...(toVersion !== undefined ? { toVersion } : {})
      });
    },
    [send]
  );

  const simulateFactoryTurn = useCallback(
    (input: {
      slug: string;
      message: string;
      version?: number;
      compareWithVersion?: number;
    }) => {
      setState((current) => ({
        ...current,
        factoryStatus: input.compareWithVersion
          ? `Running A/B Version Arena on ${input.slug} (v${input.version} vs v${input.compareWithVersion})…`
          : `Simulating turn on ${input.slug} (Egyptian PII scrubber + Arabic Output Guard)…`
      }));
      send({
        type: "factory_simulate",
        id: crypto.randomUUID(),
        ...input
      });
    },
    [send]
  );

  const runFactoryGates = useCallback(
    (slug?: string) => {
      setState((current) => ({
        ...current,
        factoryStatus: `Running 5-Stage CI/CD Release Gates & Adversarial Red-Team battery on ${slug ?? "active project"}…`
      }));
      send({
        type: "factory_run_gates",
        id: crypto.randomUUID(),
        ...(slug ? { slug } : {})
      });
    },
    [send]
  );

  const exportFactoryBundle = useCallback(
    (slug: string, version?: number) => {
      setState((current) => ({
        ...current,
        factoryStatus: `Generating HMAC-SHA256 signed release bundle for ${slug}${version ? ` @ v${version}` : ""}…`
      }));
      send({
        type: "factory_export",
        id: crypto.randomUUID(),
        slug,
        ...(version !== undefined ? { version } : {})
      });
    },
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

  const removeSession = useCallback(
    (sessionId: string) =>
      new Promise<void>((resolve, reject) => {
        const id = crypto.randomUUID();
        const done = () => {
          clearTimeout(timer);
          agent.removeEventListener("message", onMessage);
          agent.removeEventListener("close", onClose);
        };
        const onClose = () => {
          done();
          reject(new Error("The connection closed before the session was deleted"));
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
          else resolve();
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error("Deleting the session timed out"));
        }, 30_000);
        agent.addEventListener("message", onMessage);
        agent.addEventListener("close", onClose);
        send({ type: "delete", id, sessionId });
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

  const refreshSubagents = useCallback(
    () => send({ type: "subagents_list", id: crypto.randomUUID() }),
    [send]
  );
  const startSubagentTask = useCallback(
    (role: string, task: string, reason = "Started from UI") => {
      setState((current) => ({
        ...current,
        factoryStatus: `Launched subagent "${role}": ${task}`
      }));
      send({
        type: "subagent_create",
        id: crypto.randomUUID(),
        role,
        task,
        reason
      });
    },
    [send]
  );
  const replySubagentTask = useCallback(
    (taskId: string, reply: string, terminate = false) =>
      send({ type: "subagent_reply", id: crypto.randomUUID(), taskId, reply, terminate }),
    [send]
  );
  const destroySubagentTask = useCallback(
    (taskId: string) =>
      send({ type: "subagent_destroy", id: crypto.randomUUID(), taskId }),
    [send]
  );

  return {
    ...state,
    replyQuestion,
    replyPermission,
    compact,
    submit,
    abort,
    create,
    removeSession,
    setModelPolicy,
    manageMcp,
    refreshDiagnostics,
    correlateVoiceCall,
    browseWorkspace,
    uploadWorkspaceFile,
    downloadWorkspaceFile,
    openWorkspaceFile,
    refreshFactory,
    publishFactoryProject,
    activateFactoryVersion,
    rollbackFactoryProject,
    diffFactoryVersions,
    simulateFactoryTurn,
    runFactoryGates,
    exportFactoryBundle,
    refreshSubagents,
    startSubagentTask,
    replySubagentTask,
    destroySubagentTask,
    subagentSessions: state.subagentTasks,
    abortSubagent: destroySubagentTask,
    fail,
    clearError
  };
}
