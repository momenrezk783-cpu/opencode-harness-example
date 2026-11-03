import type { Plugin } from "@opencode/plugin";
import type { RunRequest, RunResult } from "./mizan-linux-sandbox";

const MAX_COMMAND_ARGS = 64;
const MAX_COMMAND_CHARS = 8_000;
const MAX_TIMEOUT_MS = 120_000;

/** Adds a Linux-container command tool without changing the existing workspace or tool APIs. */
export function mizanLinuxSandboxTools(env: Env, sandboxName: string): Plugin.Plugin {
  return {
    id: "mizan.linux-sandbox",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "linux_exec",
          description: "Run an argv command in this agent's separate persistent Linux container. The container has Node.js, npm and git, has no outbound Internet, and is limited to 120 seconds. Use bash -lc as argv when shell syntax is needed.",
          input: {
            type: "object",
            properties: {
              cmd: {
                type: "array",
                minItems: 1,
                maxItems: MAX_COMMAND_ARGS,
                items: { type: "string" },
                description: "Executable and arguments, e.g. [\"node\", \"--version\"] or [\"bash\", \"-lc\", \"npm test\"]"
              },
              timeoutMs: {
                type: "integer",
                minimum: 1,
                maximum: MAX_TIMEOUT_MS,
                description: "Optional timeout in milliseconds; defaults to 30000 and is capped at 120000."
              }
            },
            required: ["cmd"]
          },
          options: { codemode: false },
          async execute(input) {
            const command = input as { cmd?: unknown; timeoutMs?: unknown };
            if (!Array.isArray(command.cmd) || command.cmd.length < 1 || command.cmd.length > MAX_COMMAND_ARGS ||
                command.cmd.some((part) => typeof part !== "string") ||
                command.cmd.reduce((sum: number, part: string) => sum + part.length, 0) > MAX_COMMAND_CHARS) {
              throw new Error("Invalid linux_exec cmd; provide 1-64 string arguments totaling at most 8000 characters.");
            }
            if (command.timeoutMs !== undefined &&
                (!Number.isInteger(command.timeoutMs) || (command.timeoutMs as number) < 1 || (command.timeoutMs as number) > MAX_TIMEOUT_MS)) {
              throw new Error("timeoutMs must be an integer between 1 and 120000.");
            }
            const namespace = env.MIZAN_DEV_SANDBOX;
            if (!namespace) throw new Error("MIZAN_DEV_SANDBOX binding is not configured.");
            const stub = namespace.get(namespace.idFromName(sandboxName));
            const result = await stub.runCommand({
              cmd: command.cmd as string[],
              ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs as number })
            } satisfies RunRequest) as RunResult;
            return {
              content: [
                `Exit code: ${result.exitCode}`,
                result.stdout ? `STDOUT:\n${result.stdout}` : "",
                result.stderr ? `STDERR:\n${result.stderr}` : ""
              ].filter(Boolean).join("\n\n")
            };
          }
        });
      });
    }
  };
}
