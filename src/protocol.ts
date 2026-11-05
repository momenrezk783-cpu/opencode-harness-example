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

/**
 * This app's WebSocket protocol, served by `sockets.ts`. The harness knows
 * nothing about it: it is one way to put a session's transcript, its live
 * events and `session.submit()` on a socket.
 */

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
  | { readonly type: "mcp_add"; readonly id?: string; readonly name: string; readonly url: string }
  | { readonly type: "mcp_set_enabled"; readonly id?: string; readonly name: string; readonly enabled: boolean }
  | { readonly type: "mcp_remove"; readonly id?: string; readonly name: string }
  | {
      readonly type: "set_model_policy";
      readonly id?: string;
      readonly policy?: ModelSelectionPolicy;
      readonly selected?: ModelSelection;
      readonly paidModelsApproved?: boolean;
    };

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
  | { readonly type: "mcp_state"; readonly servers: readonly { name: string; url: string; enabled: boolean; status?: string }[] }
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
