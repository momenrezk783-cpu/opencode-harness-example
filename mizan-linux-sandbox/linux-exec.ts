import type { Plugin } from "@opencode/plugin";
import type { MizanDevSandbox, WorkspaceFile } from "./src/linux-sandbox.js";
import {
  MAX_SYNC_FILES,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  shouldSyncWorkspacePath
} from "./src/linux-sandbox-safety.js";

type SandboxNamespace = DurableObjectNamespace<MizanDevSandbox>;

export interface SandboxWorkspaceBridge {
  readonly fs: {
    readdir(path: string): Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>>;
    stat(path: string): Promise<{ isDirectory: boolean; isFile: boolean; size: number }>;
    readFile(path: string, encoding: "utf8"): Promise<string>;
    mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
    writeFile(path: string, content: string | Uint8Array): Promise<void>;
  };
}

export async function collectWorkspaceFiles(
  workspace?: SandboxWorkspaceBridge,
  extraFiles: readonly WorkspaceFile[] = []
): Promise<WorkspaceFile[]> {
  const byPath = new Map<string, string>();
  let totalBytes = 0;

  if (workspace) {
    const walk = async (dir: string): Promise<void> => {
      let entries: Array<{ name: string; isDirectory: boolean; isFile: boolean }> = [];
      try {
        entries = await workspace.fs.readdir(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = `${dir === "/" ? "" : dir}/${entry.name}`;
        if (!shouldSyncWorkspacePath(path)) continue;
        if (entry.isDirectory) {
          await walk(path);
          continue;
        }
        if (!entry.isFile) continue;
        if (byPath.size >= MAX_SYNC_FILES) break;
        try {
          const stat = await workspace.fs.stat(path);
          if (stat.size > MAX_SYNC_FILE_BYTES || totalBytes + stat.size > MAX_SYNC_TOTAL_BYTES) {
            continue;
          }
          const content = await workspace.fs.readFile(path, "utf8");
          if (content.includes("\0")) continue;
          byPath.set(path, content);
          totalBytes += stat.size;
        } catch {
          // Ignore unreadable or binary files
        }
      }
    };
    await walk("/workspace");
  }

  for (const file of extraFiles) {
    if (
      file &&
      typeof file.path === "string" &&
      typeof file.content === "string" &&
      shouldSyncWorkspacePath(file.path)
    ) {
      byPath.set(file.path, file.content);
    }
  }

  return Array.from(byPath.entries())
    .slice(0, MAX_SYNC_FILES)
    .map(([path, content]) => ({ path, content }));
}

export async function applySandboxFilesToWorkspace(
  workspace: SandboxWorkspaceBridge | undefined,
  files: readonly WorkspaceFile[]
): Promise<string[]> {
  if (!workspace || files.length === 0) return [];
  const persisted: string[] = [];
  for (const file of files) {
    if (!shouldSyncWorkspacePath(file.path)) continue;
    try {
      const slashIdx = file.path.lastIndexOf("/");
      const parent = slashIdx > 0 ? file.path.slice(0, slashIdx) : "/workspace";
      await workspace.fs.mkdir(parent, { recursive: true });
      await workspace.fs.writeFile(file.path, file.content);
      persisted.push(file.path);
    } catch {
      // Ignore write failures on individual paths
    }
  }
  return persisted;
}

/**
 * Registers MizanDevSandbox tools (`linux_exec`, `linux_sync_workspace`, `linux_sandbox_status`)
 * for an OpenCodeAgent Durable Object, with automatic bidirectional `/workspace` synchronization
 * and Safe Frame confirmation gating.
 */
export function createLinuxSandboxPlugin(
  namespace: SandboxNamespace,
  agentId: string,
  workspace?: SandboxWorkspaceBridge
): Plugin.Plugin {
  return {
    id: "mizan.linux-sandbox",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "linux_sandbox_status",
          description:
            "Safe Frame Read-Only: Check the MizanDevSandbox Linux container status, installed CLI versions (node, npm, git, python3), timeout limits (up to 600s), and synced /workspace files. Does not require confirmation.",
          input: {
            type: "object",
            properties: {}
          },
          options: { codemode: false },
          async execute() {
            const stub = namespace.get(namespace.idFromName("agent:" + agentId));
            const status = await stub.getStatus();
            return {
              content: JSON.stringify(status, null, 2)
            };
          }
        });

        editor.add({
          name: "linux_sync_workspace",
          description:
            "Synchronize text files between the Durable Object /workspace and the isolated MizanDevSandbox Linux container (excludes secrets, .git, and node_modules). Direction 'to_sandbox' is safe; 'from_sandbox' or 'bidirectional' requires confirmed: true.",
          input: {
            type: "object",
            properties: {
              direction: {
                type: "string",
                enum: ["to_sandbox", "from_sandbox", "bidirectional"],
                description: "Sync direction between Durable Object /workspace and Linux container (defaults to 'bidirectional')."
              },
              confirmed: {
                type: "boolean",
                description: "Required when syncing container changes back into Durable Object /workspace."
              }
            }
          },
          options: { codemode: false },
          async execute(input) {
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            const direction =
              args.direction === "to_sandbox" || args.direction === "from_sandbox"
                ? args.direction
                : "bidirectional";

            if (direction !== "to_sandbox" && args.confirmed !== true) {
              return {
                content: [
                  "CONFIRMATION_REQUIRED (Safe Frame)",
                  "Tool: linux_sync_workspace",
                  `Direction: ${direction}`,
                  "Status: Waiting for explicit user approval to write container files into /workspace.",
                  "Instruction: Ask the user for permission and re-invoke with `confirmed: true`."
                ].join("\n")
              };
            }

            const outgoing =
              direction === "from_sandbox"
                ? []
                : await collectWorkspaceFiles(workspace);
            const stub = namespace.get(namespace.idFromName("agent:" + agentId));
            const synced = await stub.syncWorkspace(outgoing);
            const persistedPaths =
              direction === "to_sandbox"
                ? []
                : await applySandboxFilesToWorkspace(workspace, synced.files);

            return {
              content: JSON.stringify(
                {
                  status: "synced",
                  direction,
                  pushedToSandboxCount: outgoing.length,
                  containerFileCount: synced.syncedFiles,
                  persistedToWorkspaceCount: persistedPaths.length,
                  persistedPaths: persistedPaths.slice(0, 50),
                  skippedFiles: synced.skippedFiles
                },
                null,
                2
              )
            };
          }
        });

        editor.add({
          name: "linux_exec",
          description:
            "Execute a bash command inside this agent's isolated MizanDevSandbox Linux container (Node 22, npm, npx, git, python3, curl, jq). Automatically syncs /workspace text files into the container before execution and persists created/modified text files back into /workspace afterwards. Requires confirmed: true.",
          input: {
            type: "object",
            properties: {
              command: {
                type: "string",
                description: "Bash command to execute inside /workspace (or `cwd`)."
              },
              confirmed: {
                type: "boolean",
                description: "Must be true to authorize this command under Safe Frame."
              },
              cwd: {
                type: "string",
                description: "Optional working directory inside /workspace (defaults to '/workspace')."
              },
              timeoutSeconds: {
                type: "number",
                description: "Optional timeout in seconds (5 to 600, defaults to 120). Increase for git clone, installs, or builds."
              },
              background: {
                type: "boolean",
                description: "Set true for long-running servers or daemons (e.g. npx shellway start) so the command starts in the background and returns immediately without timing out (exitCode 124)."
              },
              files: {
                type: "array",
                description:
                  "Optional additional workspace text files to write before execution. Paths must be absolute paths inside /workspace.",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    content: { type: "string" }
                  },
                  required: ["path", "content"],
                  additionalProperties: false
                }
              }
            },
            required: ["command"]
          },
          options: { codemode: false },
          async execute(input) {
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            const command = typeof args.command === "string" ? args.command.trim() : "";
            if (!command) {
              throw new Error("A non-empty command string is required.");
            }
            const cwd =
              typeof args.cwd === "string" && args.cwd.trim()
                ? args.cwd.trim()
                : "/workspace";

            if (args.confirmed !== true) {
              return {
                content: [
                  "CONFIRMATION_REQUIRED (Safe Frame)",
                  "Tool: linux_exec",
                  `Command: ${command}`,
                  `Working Directory: ${cwd}`,
                  "Status: Blocked until user grants permission.",
                  "Instruction: Present the exact command to the user and ask for confirmation ('Approve & Run / Cancel'). Re-invoke with `confirmed: true` only after explicit approval."
                ].join("\n")
              };
            }

            const explicitFiles = Array.isArray(args.files)
              ? (args.files as WorkspaceFile[])
              : [];
            const mergedFiles = await collectWorkspaceFiles(workspace, explicitFiles);

            const stub = namespace.get(
              namespace.idFromName("agent:" + agentId)
            );
            const result = await stub.runCommand(command, mergedFiles, {
              cwd,
              timeoutSeconds:
                typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : undefined,
              background: Boolean(args.background)
            });

            const persistedPaths = await applySandboxFilesToWorkspace(
              workspace,
              result.files
            );

            return {
              content: JSON.stringify(
                {
                  status: result.status,
                  exitCode: result.exitCode,
                  timedOut: result.timedOut,
                  timeoutSeconds: result.timeoutSeconds,
                  cwd: result.cwd,
                  stdout: result.stdout,
                  stderr: result.stderr,
                  syncedFiles: result.syncedFiles,
                  skippedFiles: result.skippedFiles,
                  persistedToWorkspacePaths: persistedPaths.slice(0, 50)
                },
                null,
                2
              )
            };
          }
        });
      });
    }
  };
}
