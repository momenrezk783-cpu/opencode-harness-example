import { DurableObject } from "cloudflare:workers";
import { Files } from "@cloudflare/sandbox";
import {
  MAX_SYNC_FILES,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  shouldSyncWorkspacePath,
  validateLinuxCommand,
  validateWorkspaceFiles
} from "./linux-sandbox-safety.js";

const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const COMMAND_TIMEOUT_SECONDS = 20;
const MAX_OUTPUT_CHARS = 12_000;

type WorkspaceFile = { path: string; content: string };
type SandboxRunResult = {
  exitCode: number;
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
        enableInternet: false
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

  async runCommand(commandValue: unknown, incomingFilesValue: unknown): Promise<SandboxRunResult> {
    return this.withLock(async () => {
      const command = validateLinuxCommand(commandValue);
      const incomingFiles = validateWorkspaceFiles(incomingFilesValue);
      await this.ensureRunning();
      await this.writeWorkspace(incomingFiles);

      const outputPrefix = "/tmp/mizan-linux-" + crypto.randomUUID();
      const stdoutPath = outputPrefix + ".stdout";
      const stderrPath = outputPrefix + ".stderr";
      const wrapper = [
        "set +e",
        "/bin/bash -lc \"$1\" > \"$2\" 2> \"$3\"",
        "status=$?",
        "/usr/bin/tail -c " + MAX_OUTPUT_CHARS + " \"$2\"",
        "/usr/bin/tail -c " + MAX_OUTPUT_CHARS + " \"$3\" >&2",
        "/bin/rm -f \"$2\" \"$3\"",
        "exit \"$status\""
      ].join("\n");
      const process = await this.#container.exec([
        "/usr/bin/timeout", "-k", "3s", COMMAND_TIMEOUT_SECONDS + "s",
        "/bin/bash", "-lc", wrapper, "mizan-linux-wrapper", command, stdoutPath, stderrPath
      ], { cwd: "/workspace" });
      const output = await process.output();
      const decoder = new TextDecoder();
      const stdout = decoder.decode(output.stdout);
      const stderr = decoder.decode(output.stderr);

      // Persist text-file changes back into the existing Durable Object workspace.
      const synced = await this.readWorkspace();
      return {
        exitCode: output.exitCode,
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
