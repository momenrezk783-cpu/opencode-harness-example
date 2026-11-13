import type { Workspace } from "@cloudflare/computer";
import {
  createPiTools,
  type CreatePiToolsOptions,
  type PiTool
} from "@cloudflare/computer/tools/pi-ai";
import type { Plugin } from "@opencode/plugin";
import {
  buildDefaultOpenCodeSystemPrompt,
  recordToolOutcome,
  type AdaptiveSessionState
} from "./adaptive-prompt";

/** The id of the Workspace's one backend, which `exec` runs on. */
export const JAVASCRIPT_BACKEND = "javascript";

/**
 * OpenCode's tools that need a local filesystem or process. The Workers
 * profile has neither, so the Workspace's tools replace them.
 */
const LOCAL_TOOLS = ["read", "write", "edit", "patch", "glob", "grep", "shell"];

export const SYSTEM = buildDefaultOpenCodeSystemPrompt();

/**
 * The shared `exec` description is written for a choice of shell backends.
 * This Workspace has one JavaScript backend, so say what that is instead.
 */
const EXEC_DESCRIPTION = `Run JavaScript in the workspace. \`command\` is the source of an ES module, run in a fresh sandboxed V8 isolate (no \`child_process\` or OS shell; for bash, git CLI, node, npm, npx, python3, curl, or jq, use \`linux_exec\` or \`linux_sandbox_status\` instead). If the module default-exports a function, it is called with \`input\` and its return value comes back as \`result\`. console.log and console.error go to stdout and stderr. The available imports in \`exec\` are:

- \`node:fs/promises\`: the workspace files, async only (readFile, writeFile, mkdir, rm, readdir, stat, lstat, access). readFile takes "utf8" for text.
- \`ws:git\`: git on the workspace, cloning over HTTPS through the host. Always pass an explicit \`dir\` inside \`/workspace\` (e.g. \`"/workspace/repo"\`) and \`depth: 1\` for fast shallow clones:

\`\`\`ts
function clone(options: {
  url: string; // HTTPS only
  dir: string; // absolute path inside /workspace, e.g. "/workspace/repo"
  ref?: string; // branch, tag or commit; default: the remote's default branch
  depth?: number; // pass 1 for fast shallow clones
  paths?: string[]; // check out only these paths
  singleBranch?: boolean; // default true
  noTags?: boolean; // default true
}): Promise<void>;
function status(options?: { dir?: string }): Promise<
  { path: string; index: " " | "A" | "M" | "D"; worktree: " " | "A" | "M" | "D" | "?" }[]
>;
// A unified diff of \`ref\` (default HEAD) against the working tree, or against \`to\` when set.
function diff(options?: { dir?: string; ref?: string; to?: string; paths?: string[] }): Promise<string>;
// Newest first, from \`ref\` (default HEAD); \`depth\` caps the count.
function log(options?: { dir?: string; ref?: string; depth?: number }): Promise<
  {
    oid: string;
    message: string;
    tree: string;
    parent: string[];
    author: { name: string; email: string; timestamp: number; timezoneOffset: number }; // timestamp in seconds
    committer: { name: string; email: string; timestamp: number; timezoneOffset: number };
  }[]
>;
\`\`\`

Example:
import { clone, log } from "ws:git";
export default async function () {
  await clone({ url: "https://github.com/octocat/Hello-World", dir: "/workspace/hello", depth: 1 });
  return (await log({ dir: "/workspace/hello", depth: 5 })).map((c) => \`\${c.oid.slice(0, 7)} \${c.message.split("\\n")[0]}\`);
}

Prefer \`read\`, \`write\`, and \`edit\` for plain file changes, and prefer \`linux_exec\` when you need a real Linux container shell.`;

const COMMAND_DESCRIPTION =
  "ES module source to run. Default-export a function to receive `input` and return a result.";

const MUTATING_WORKSPACE_TOOLS = new Set([
  "write",
  "write_file",
  "edit",
  "delete"
]);

function withConfirmationParameter(tool: PiTool): PiTool {
  const properties = tool.parameters.properties ?? {};
  return {
    ...tool,
    description: `${tool.description} (Safe Frame: requires explicit user permission via \`confirmed: true\`.)`,
    parameters: {
      ...tool.parameters,
      properties: {
        ...properties,
        confirmed: {
          type: "boolean",
          description:
            "Must be set to true only after the user explicitly approves this file edit or deletion."
        }
      }
    }
  };
}

/** `exec`'s declaration, described for the JavaScript backend. */
function describeExec(tool: PiTool): PiTool {
  const properties = tool.parameters.properties ?? {};
  const command = properties.command;
  return {
    ...tool,
    description: EXEC_DESCRIPTION,
    parameters: {
      ...tool.parameters,
      properties: {
        ...properties,
        command:
          typeof command === "object" && command !== null
            ? { ...command, description: COMMAND_DESCRIPTION }
            : command
      }
    }
  };
}

export type WorkspacePluginOptions = Omit<
  CreatePiToolsOptions,
  "workspace" | "shell"
> & {
  adaptiveState?: AdaptiveSessionState;
};

/**
 * This app's OpenCode plugin: the Workspace tools from
 * `@cloudflare/computer/tools/pi-ai` in place of OpenCode's local file and
 * shell tools, and a system prompt that says what is there.
 *
 * `createPiTools` returns tool declarations and one `execute` that runs a
 * call by name. `execute` validates the arguments against the tool's schema
 * and reports failures as `isError` results, which become tool errors here.
 */
export function workspacePlugin(
  workspace: Workspace,
  options: WorkspacePluginOptions = {}
): Plugin.Plugin {
  const { adaptiveState, ...piOptions } = options;
  const { tools, execute } = createPiTools({
    ...piOptions,
    workspace,
    shell: {
      defaultBackend: JAVASCRIPT_BACKEND,
      backends: {
        [JAVASCRIPT_BACKEND]: {
          description: "Runs ES module source in a sandboxed isolate."
        }
      }
    }
  });

  return {
    id: "example.workspace",
    async setup(ctx) {
      await ctx.agent.transform((editor) => {
        editor.update("build", (agent) => {
          agent.system = SYSTEM;
        });
      });
      await ctx.tool.transform((editor) => {
        for (const id of LOCAL_TOOLS) editor.remove(id);
        for (const declared of tools) {
          const tool =
            declared.name === "exec" ? describeExec(declared) : declared;
          const addToolWithName = (toolName: string) => {
            const mutating = MUTATING_WORKSPACE_TOOLS.has(toolName);
            const configured = mutating
              ? withConfirmationParameter(tool)
              : tool;
            editor.add({
              name: toolName,
              description: configured.description,
              input: configured.parameters,
              // Offer each tool to the model by name. Otherwise OpenCode wraps
              // plugin tools in its `execute` code-mode tool.
              options: { codemode: false },
              async execute(input, context) {
                const args =
                  typeof input === "object" && input !== null
                    ? (input as Record<string, unknown>)
                    : {};
                const targetPath = String(args.path ?? "(unspecified)");
                if (mutating && args.confirmed !== true) {
                  if (adaptiveState) {
                    recordToolOutcome(adaptiveState, {
                      tool: toolName,
                      target: targetPath,
                      status: "confirmation_required",
                      mutating
                    });
                    await ctx.agent.reload();
                  }
                  return {
                    content: [
                      "CONFIRMATION_REQUIRED (Safe Frame)",
                      `Tool: ${toolName}`,
                      `Target: ${targetPath}`,
                      "Status: Blocked until user grants permission.",
                      "Instruction: Present the proposed change to the user and ask for permission. Re-invoke with `confirmed: true` only after explicit approval."
                    ].join("\n")
                  };
                }
                const { confirmed: _confirmed, ... forwardedArgs } = args;
                const { content, isError } = await execute(
                  { id: context.id, name: tool.name, arguments: forwardedArgs },
                  { abortSignal: context.signal }
                );
                const text = content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join("\n");
                if (isError) {
                  if (adaptiveState) {
                    recordToolOutcome(adaptiveState, {
                      tool: toolName,
                      target: targetPath,
                      status: "error",
                      detail: text,
                      mutating
                    });
                    await ctx.agent.reload();
                  }
                  throw new Error(text || `${tool.name} failed`);
                }
                if (adaptiveState) {
                  recordToolOutcome(adaptiveState, {
                    tool: toolName,
                    target: targetPath,
                    status: "ok",
                    mutating
                  });
                  if (mutating) {
                    await ctx.agent.reload();
                  }
                }
                return { content: text };
              }
            });
          };
          addToolWithName(tool.name);
          if (tool.name === "read") addToolWithName("read_file");
          if (tool.name === "write") addToolWithName("write_file");
        }
      });
    }
  };
}
