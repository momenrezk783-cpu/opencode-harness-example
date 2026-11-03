import type { Plugin } from "@opencode/plugin";
import type { MizanDevSandbox } from "./src/linux-sandbox.js";

type SandboxNamespace = DurableObjectNamespace<MizanDevSandbox>;

type WorkspaceFile = {
  path: string;
  content: string;
};

/**
 * Registers linux_exec as an OpenCode tool backed by the isolated Mizan
 * Durable Object container. The sandbox itself keeps network access disabled.
 */
export function createLinuxSandboxPlugin(
  namespace: SandboxNamespace
): Plugin {
  return {
    id: "mizan.linux-sandbox",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "linux_exec",
          description:
            "Execute a shell command in the isolated Mizan Linux container. The container has no network access. Workspace text files are synchronized in and out with secret files, dependency folders, and build caches excluded.",
          input: {
            type: "object",
            properties: {
              command: {
                type: "string",
                description: "Shell command to execute inside /workspace."
              },
              files: {
                type: "array",
                description:
                  "Optional workspace text files to write before execution. Paths must be absolute paths inside /workspace.",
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
            required: ["command"],
            additionalProperties: false
          },
          options: { codemode: false },
          async execute(input) {
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            if (typeof args.command !== "string" || !args.command.trim()) {
              throw new Error("A non-empty command string is required.");
            }
            const files = args.files === undefined ? [] : args.files;
            if (!Array.isArray(files)) {
              throw new Error("files must be an array of workspace files.");
            }
            const stub = namespace.get(namespace.idFromName("default"));
            const result = await stub.runCommand(
              args.command,
              files as WorkspaceFile[]
            );
            return { content: JSON.stringify(result, null, 2) };
          }
        });
      });
    }
  };
}
