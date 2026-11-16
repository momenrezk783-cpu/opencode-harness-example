import type {
  OpenCodeMessage,
  OpenCodePendingOperation,
  OpenCodeSessionEvent,
  OpenCodeSessionId,
  OpenCodeSessionInfo,
  OpenCodeWhenBusy
} from "agents/harness/opencode";
import type {
  ModelRouterConfig,
  ModelSelection,
  ModelSelectionPolicy
} from "./model-router";
import type {
  DiagnosticsReport,
  VoiceCallCorrelationReport,
  VoiceCallDiagnosticInput
} from "./diagnostics";
import type {
  FactoryStateSnapshot,
  ProjectKind,
  PublishProjectInput,
  VoiceIndustry
} from "./factory";

/**
 * This app's WebSocket protocol, served by `sockets.ts`. The harness knows
 * nothing about it: it is one way to put a session's transcript, its live
 * events and `session.submit()` on a socket.
 */

export type McpServerView = {
  readonly name: string;
  readonly url: string;
  readonly enabled: boolean;
  readonly status?: string;
  readonly authHeaderEnv?: string;
  readonly latencyMs?: number;
  readonly lastCheckedAt?: number;
  readonly healthError?: string;
};

/** Client → server. Commands with an `id` get a `result` or `error` back. */
export type ClientMessage =
  | {
      readonly type: "submit";
      readonly id?: string;
      readonly text: string;
      readonly whenBusy?: OpenCodeWhenBusy;
      readonly attachments?: readonly { readonly name: string; readonly contentBase64: string }[];
    }
  | { readonly type: "abort"; readonly id?: string }
  | { readonly type: "create"; readonly id?: string }
  | { readonly type: "resync"; readonly id?: string }
  | { readonly type: "mcp_list"; readonly id?: string }
  | { readonly type: "workspace_list"; readonly id?: string; readonly path: string }
  | { readonly type: "workspace_read"; readonly id?: string; readonly path: string }
  | {
      readonly type: "mcp_add";
      readonly id?: string;
      readonly name: string;
      readonly url: string;
      readonly authHeaderEnv?: string;
    }
  | { readonly type: "mcp_set_enabled"; readonly id?: string; readonly name: string; readonly enabled: boolean }
  | { readonly type: "mcp_remove"; readonly id?: string; readonly name: string }
  | { readonly type: "mcp_probe"; readonly id?: string; readonly name?: string }
  | { readonly type: "diagnostics_get"; readonly id?: string; readonly probeVoice?: boolean }
  | {
      readonly type: "voice_correlate";
      readonly id?: string;
      readonly payload: VoiceCallDiagnosticInput;
    }
  | { readonly type: "factory_get"; readonly id?: string }
  | {
      readonly type: "factory_publish";
      readonly id?: string;
      readonly payload: PublishProjectInput;
    }
  | {
      readonly type: "factory_activate";
      readonly id?: string;
      readonly slug: string;
      readonly version: number;
    }
  | {
      readonly type: "factory_rollback";
      readonly id?: string;
      readonly slug: string;
    }
  | {
      readonly type: "factory_diff";
      readonly id?: string;
      readonly slug: string;
      readonly fromVersion?: number;
      readonly toVersion?: number;
    }
  | {
      readonly type: "factory_simulate";
      readonly id?: string;
      readonly slug: string;
      readonly message: string;
      readonly version?: number;
      readonly compareWithVersion?: number;
    }
  | {
      readonly type: "factory_run_gates";
      readonly id?: string;
      readonly slug?: string;
    }
  | {
      readonly type: "factory_export";
      readonly id?: string;
      readonly slug: string;
      readonly version?: number;
    }
  | {
      readonly type: "set_model_policy";
      readonly id?: string;
      readonly policy?: ModelSelectionPolicy;
      readonly selected?: ModelSelection;
      readonly paidModelsApproved?: boolean;
    };

export type { FactoryStateSnapshot, ProjectKind, PublishProjectInput, VoiceIndustry };

/** One session's state: what a client renders. */
export type SessionSnapshot = {
  readonly session: OpenCodeSessionId;
  /** The whole transcript, compacted messages included. */
  readonly messages: readonly OpenCodeMessage[];
  readonly busy: boolean;
  readonly pending: readonly OpenCodePendingOperation[];
};

export type ModelRouterState = {
  readonly config: ModelRouterConfig;
  readonly activeSelection: ModelSelection;
  readonly activeModel: { readonly providerID: string; readonly id: string };
};

/** Server → client. */
export type ServerMessage =
  | { readonly type: "hello"; readonly session: OpenCodeSessionId }
  | {
      readonly type: "sessions";
      readonly sessions: readonly OpenCodeSessionInfo[];
    }
  | ({ readonly type: "model_router" } & ModelRouterState)
  | { readonly type: "mcp_state"; readonly servers: readonly McpServerView[] }
  | {
      readonly type: "diagnostics_state";
      readonly report: DiagnosticsReport;
      readonly voiceCorrelation?: VoiceCallCorrelationReport;
    }
  | {
      readonly type: "factory_state";
      readonly state: FactoryStateSnapshot;
    }
  | {
      readonly type: "workspace_files";
      readonly path: string;
      readonly entries: readonly { name: string; path: string; isDirectory: boolean; size?: number }[];
    }
  | {
      readonly type: "workspace_file";
      readonly path: string;
      readonly content: string;
      readonly size: number;
      readonly modifiedAt: number;
    }
  /** Replaces the client's state for the session. */
  | ({ readonly type: "snapshot" } & SessionSnapshot)
  /** The session's events from `session.events()`, live deltas included. */
  | { readonly type: "event"; readonly event: OpenCodeSessionEvent }
  | { readonly type: "result"; readonly id: string; readonly result: unknown }
  | {
      readonly type: "error";
      readonly id?: string;
      readonly message: string;
      /** Set when the socket's session does not exist; the socket closes. */
      readonly code?: "unknown_session";
    };
