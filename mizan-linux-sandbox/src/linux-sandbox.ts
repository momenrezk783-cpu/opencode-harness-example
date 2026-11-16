import { DurableObject } from "cloudflare:workers";
import { Files } from "@cloudflare/sandbox";
import {
  MAX_SYNC_FILES,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  normalizeCommandTimeout,
  normalizeSandboxCwd,
  shouldSyncWorkspacePath,
  validateLinuxCommand,
  validateWorkspaceFiles
} from "./linux-sandbox-safety.js";

const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 16_000;

export type WorkspaceFile = { path: string; content: string };

export type SandboxRunOptions = {
  timeoutSeconds?: number;
  cwd?: string;
  background?: boolean;
};

export type SandboxRunResult = {
  status: "ok" | "non_zero_exit" | "timed_out" | "background_started";
  exitCode: number;
  timedOut: boolean;
  timeoutSeconds: number;
  cwd: string;
  stdout: string;
  stderr: string;
  files: WorkspaceFile[];
  syncedFiles: number;
  skippedFiles: number;
};

export class MizanDevSandbox extends DurableObject<Env> {
  readonly #container: NonNullable<DurableObjectState["container"]>;
  readonly #files: Files;
  #queue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.container) throw new Error("Mizan Linux container is not configured.");
    this.#container = ctx.container;
    this.#files = new Files(ctx.container);

    // Durable Objects can restart while a container is still running.
    if (this.#container.running) {
      void ctx.blockConcurrencyWhile(() =>
        this.#container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)
      );
    }
  }

  private async ensureRunning(): Promise<void> {
    if (!this.#container.running) {
      this.#container.start({
        image: this.#container.images.workspace,
        instance: "basic",
        // Outbound internet is enabled inside the isolated microVM so git clone,
        // npm, npx, and curl work without hanging. Worker secrets are never passed
        // into the container and shouldSyncWorkspacePath strips all secret files.
        enableInternet: true
      });
    }
    await this.#container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    // exec() waits for the container to become ready; Files requires it to be running.
    const ready = await this.#container.exec(["/bin/mkdir", "-p", "/workspace"]);
    const result = await ready.output();
    if (result.exitCode !== 0) throw new Error("Could not prepare the Linux workspace directory.");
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

  private async writeWorkspace(files: WorkspaceFile[]): Promise<void> {
    for (const file of files) {
      const parent = file.path.slice(0, file.path.lastIndexOf("/"));
      await this.#files.mkdir(parent, { recursive: true });
      await this.#files.writeFile(file.path, file.content);
    }
  }

  private async readWorkspace(): Promise<{ files: WorkspaceFile[]; skippedFiles: number }> {
    const files: WorkspaceFile[] = [];
    let totalBytes = 0;
    let skippedFiles = 0;

    const walk = async (directory: string): Promise<void> => {
      for (const entry of await this.#files.readDirectory(directory)) {
        const path = directory + "/" + entry.name;
        if (!shouldSyncWorkspacePath(path)) continue;
        if (entry.type === "directory") {
          await walk(path);
          continue;
        }
        if (entry.type !== "file") continue;
        if (files.length >= MAX_SYNC_FILES) {
          skippedFiles++;
          continue;
        }
        try {
          const stat = await this.#files.stat(path);
          const size = Number(stat.size);
          if (size > MAX_SYNC_FILE_BYTES || totalBytes + size > MAX_SYNC_TOTAL_BYTES) {
            skippedFiles++;
            continue;
          }
          const response = await this.#files.readFile(path);
          const bytes = new Uint8Array(await response.arrayBuffer());
          const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          files.push({ path, content });
          totalBytes += bytes.byteLength;
        } catch {
          // Ignore binary files, unreadable entries, and files that changed during the walk.
          skippedFiles++;
        }
      }
    };

    await walk("/workspace");
    return { files, skippedFiles };
  }

  async syncWorkspace(incomingFilesValue: unknown): Promise<{
    files: WorkspaceFile[];
    syncedFiles: number;
    skippedFiles: number;
  }> {
    return this.withLock(async () => {
      const incomingFiles = validateWorkspaceFiles(incomingFilesValue ?? []);
      await this.ensureRunning();
      if (incomingFiles.length > 0) {
        await this.writeWorkspace(incomingFiles);
      }
      const synced = await this.readWorkspace();
      return {
        files: synced.files,
        syncedFiles: synced.files.length,
        skippedFiles: synced.skippedFiles
      };
    });
  }

  async getStatus(): Promise<{
    running: boolean;
    cwd: string;
    defaultTimeoutSeconds: number;
    maxTimeoutSeconds: number;
    internetEnabled: boolean;
    versions: string;
    syncedFiles: number;
    skippedFiles: number;
    files: string[];
  }> {
    return this.withLock(async () => {
      await this.ensureRunning();
      const proc = await this.#container.exec(
        [
          "/bin/bash",
          "-lc",
          "echo \"node: $(node -v 2>/dev/null || echo n/a), npm: $(npm -v 2>/dev/null || echo n/a), git: $(git --version 2>/dev/null || echo n/a), python3: $(python3 --version 2>/dev/null || echo n/a)\""
        ],
        { cwd: "/workspace" }
      );
      const out = await proc.output();
      const versions = new TextDecoder().decode(out.stdout).trim();
      const synced = await this.readWorkspace();
      return {
        running: true,
        cwd: "/workspace",
        defaultTimeoutSeconds: 120,
        maxTimeoutSeconds: 600,
        internetEnabled: true,
        versions,
        syncedFiles: synced.files.length,
        skippedFiles: synced.skippedFiles,
        files: synced.files.map((f) => f.path)
      };
    });
  }

  async runCommand(
    commandValue: unknown,
    incomingFilesValue: unknown,
    optionsValue?: unknown
  ): Promise<SandboxRunResult> {
    return this.withLock(async () => {
      const command = validateLinuxCommand(commandValue);
      const incomingFiles = validateWorkspaceFiles(incomingFilesValue ?? []);
      const rawOpts =
        typeof optionsValue === "object" && optionsValue !== null
          ? (optionsValue as SandboxRunOptions)
          : {};
      const timeoutSeconds = normalizeCommandTimeout(rawOpts.timeoutSeconds);
      const cwd = normalizeSandboxCwd(rawOpts.cwd);
      const background = Boolean(rawOpts.background);

      await this.ensureRunning();
      await this.#files.mkdir(cwd, { recursive: true });
      await this.writeWorkspace(incomingFiles);

      const outputPrefix = "/tmp/mizan-linux-" + crypto.randomUUID();
      const stdoutPath = outputPrefix + ".stdout";
      const stderrPath = outputPrefix + ".stderr";

      const envHeader = [
        "export CI=true",
        "export DEBIAN_FRONTEND=noninteractive",
        "export GIT_TERMINAL_PROMPT=0",
        "export npm_config_yes=true"
      ].join("\n");

      const wrapper = background
        ? [
            "set +e",
            envHeader,
            "nohup /bin/bash -lc \"$1\" < /dev/null > \"$2\" 2> \"$3\" &",
            "bg_pid=$!",
            "sleep 1.5",
            "echo \"[MizanDevSandbox] Started background process PID $bg_pid\"",
            "/usr/bin/tail -c " + MAX_OUTPUT_CHARS + " \"$2\"",
            "/usr/bin/tail -c " + MAX_OUTPUT_CHARS + " \"$3\" >&2",
            "exit 0"
          ].join("\n")
        : [
            "set +e",
            envHeader,
            "/bin/bash -lc \"$1\" < /dev/null > \"$2\" 2> \"$3\"",
            "status=$?",
            "/usr/bin/tail -c " + MAX_OUTPUT_CHARS + " \"$2\"",
            "/usr/bin/tail -c " + MAX_OUTPUT_CHARS + " \"$3\" >&2",
            "/bin/rm -f \"$2\" \"$3\"",
            "exit \"$status\""
          ].join("\n");

      const process = await this.#container.exec(
        [
          "/usr/bin/timeout",
          "-k",
          "3s",
          timeoutSeconds + "s",
          "/bin/bash",
          "-lc",
          wrapper,
          "mizan-linux-wrapper",
          command,
          stdoutPath,
          stderrPath
        ],
        { cwd }
      );
      const output = await process.output();
      const decoder = new TextDecoder();
      const stdout = decoder.decode(output.stdout);
      let stderr = decoder.decode(output.stderr);
      const timedOut = output.exitCode === 124;
      if (timedOut) {
        const hint = `[MizanDevSandbox] Command timed out after ${timeoutSeconds}s (exitCode 124). Pass a higher timeoutSeconds (up to 120) for slow clone/install operations, or set background: true for long-running servers/daemons.`;
        stderr = stderr ? `${stderr.trimEnd()}\n${hint}` : hint;
      }

      // Persist text-file changes back into the existing Durable Object workspace.
      const synced = await this.readWorkspace();
      const status: SandboxRunResult["status"] = background
        ? "background_started"
        : timedOut
          ? "timed_out"
          : output.exitCode === 0
            ? "ok"
            : "non_zero_exit";

      return {
        status,
        exitCode: output.exitCode,
        timedOut,
        timeoutSeconds,
        cwd,
        stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
        stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
        files: synced.files,
        syncedFiles: synced.files.length,
        skippedFiles: synced.skippedFiles
      };
    });
  }
}

declare global {
  interface Env {
    MIZAN_DEV_SANDBOX: DurableObjectNamespace<MizanDevSandbox>;
  }
}
