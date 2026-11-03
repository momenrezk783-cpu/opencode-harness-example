import { DurableObject } from "cloudflare:workers";

export interface RunRequest {
  cmd: readonly string[];
  timeoutMs?: number;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_COMMAND_ARGS = 64;
const MAX_COMMAND_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 10_000;
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;

export class MizanDevSandbox extends DurableObject<Env> {
  #queue: Promise<void> = Promise.resolve();

  private async ensureContainer() {
    const container = this.ctx.container;
    if (!container) throw new Error("MIZAN_DEV_SANDBOX container binding missing");
    if (!container.running) {
      container.start({
        image: container.images.workspace,
        instance: "basic",
        enableInternet: false
      });
    }
    // A restarted Durable Object must reapply its container inactivity policy.
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    return container;
  }

  async runCommand(args: RunRequest): Promise<RunResult> {
    if (!args || !Array.isArray(args.cmd) || args.cmd.length === 0 || args.cmd.length > MAX_COMMAND_ARGS) {
      throw new Error(`cmd must contain between 1 and ${MAX_COMMAND_ARGS} arguments`);
    }
    if (args.cmd.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
        args.cmd.reduce((total, arg) => total + arg.length, 0) > MAX_COMMAND_CHARS) {
      throw new Error(`cmd arguments must be valid strings totaling at most ${MAX_COMMAND_CHARS} characters`);
    }
    const requestedTimeout = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(requestedTimeout) || requestedTimeout < 1 || requestedTimeout > MAX_TIMEOUT_MS) {
      throw new Error(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    }

    return this.withLock(async () => {
      const container = await this.ensureContainer();
      // timeout also terminates child processes instead of merely abandoning the RPC call.
      const seconds = String(Math.max(1, Math.ceil(requestedTimeout / 1000)));
      const proc = await container.exec([
        "/usr/bin/timeout", "--signal=TERM", "--kill-after=5s", `${seconds}s`,
        ...args.cmd
      ], { cwd: "/workspace" });
      const out = await proc.output();
      const decoder = new TextDecoder();
      return {
        exitCode: out.exitCode,
        stdout: decoder.decode(out.stdout).slice(-MAX_OUTPUT_CHARS),
        stderr: decoder.decode(out.stderr).slice(-MAX_OUTPUT_CHARS)
      };
    });
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#queue;
    let release!: () => void;
    this.#queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
