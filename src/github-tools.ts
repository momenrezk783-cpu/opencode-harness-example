import type { Workspace } from "@cloudflare/computer";
import {
  createPiTools,
  type PiJSONSchema
} from "@cloudflare/computer/tools/pi-ai";
import type { Plugin } from "@opencode/plugin";
import { JAVASCRIPT_BACKEND } from "./workspace";
import type { MizanDevSandbox } from "../mizan-linux-sandbox/index.js";
import {
  applySandboxFilesToWorkspace,
  collectWorkspaceFiles
} from "../mizan-linux-sandbox/index.js";

export interface OperationalToolsEnv {
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_ALLOWED_REPOS?: string;
  readonly CLOUDFLARE_API_TOKEN?: string;
  readonly CLOUDFLARE_ACCOUNT_ID?: string;
  readonly MIZAN_DEV_SANDBOX?: DurableObjectNamespace<MizanDevSandbox>;
}

const GITHUB_API_BASE = "https://api.github.com";
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

/** Commands permitted in `run_shell_command`. Everything else is rejected. */
export const SHELL_COMMAND_ALLOWLIST = [
  "ls",
  "cat",
  "pwd",
  "find",
  "grep",
  "head",
  "tail",
  "wc",
  "stat",
  "echo",
  "git",
  "node",
  "npm",
  "npx",
  "python3",
  "wrangler"
] as const;

/** Patterns that are always forbidden in `run_shell_command`. */
const FORBIDDEN_SHELL_PATTERNS: readonly RegExp[] = [
  /\brm\b/i,
  /\bsudo\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bdd\b/i,
  /\bmkfs\b/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bkill\b/i,
  /\bcurl\b.*\|/i,
  /\bwget\b.*\|/i,
  /[;&|`$><]/,
  /\$\(/,
  /\.\.\//,
  /(?:^|\s)\/(?:etc|usr|var|bin|sbin|proc|sys|dev|root|boot)(?:\/|$)/i
];

export interface ShellValidationResult {
  readonly allowed: boolean;
  readonly executable?: (typeof SHELL_COMMAND_ALLOWLIST)[number];
  readonly args: readonly string[];
  readonly reason?: string;
}

/**
 * Validates a command string against the strict allowlist and security
 * blocklist before confirmation or execution.
 */
export function validateShellCommand(rawCommand: string): ShellValidationResult {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { allowed: false, args: [], reason: "Command must not be empty." };
  }
  if (trimmed.includes("\n") || trimmed.includes("\r")) {
    return {
      allowed: false,
      args: [],
      reason: "Multi-line shell commands are not allowed."
    };
  }
  for (const pattern of FORBIDDEN_SHELL_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        allowed: false,
        args: [],
        reason: `Command rejected by security policy (matched forbidden pattern ${pattern}).`
      };
    }
  }
  const tokens = trimmed.split(/\s+/);
  const executable = tokens[0];
  const args = tokens.slice(1);
  if (
    !executable ||
    !SHELL_COMMAND_ALLOWLIST.includes(
      executable as (typeof SHELL_COMMAND_ALLOWLIST)[number]
    )
  ) {
    return {
      allowed: false,
      args,
      reason: `Executable "${executable ?? ""}" is not in the allowlist (${SHELL_COMMAND_ALLOWLIST.join(", ")}).`
    };
  }
  return {
    allowed: true,
    executable: executable as (typeof SHELL_COMMAND_ALLOWLIST)[number],
    args
  };
}

function requireConfirmation(
  confirmed: unknown,
  actionSummary: string
): string | undefined {
  if (confirmed === true) return undefined;
  return [
    "CONFIRMATION_REQUIRED",
    `Action: ${actionSummary}`,
    "Status: Waiting for explicit user approval.",
    'Instruction: Show the exact command/operation to the user and ask for confirmation ("تشغّل / لا" / "Run / Cancel"). Re-invoke this tool with `confirmed: true` only after the user explicitly approves.'
  ].join("\n");
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return trimmed;
}

function assertSafeRepoPath(value: string): string {
  const normalized = value.trim().replace(/^\/+/, "");
  if (
    !normalized ||
    normalized.includes("..") ||
    normalized.startsWith(".git/") ||
    normalized === ".git"
  ) {
    throw new Error(`Invalid repository file path: "${value}"`);
  }
  return normalized;
}

function checkRepoAllowlist(
  env: OperationalToolsEnv,
  owner: string,
  repo: string
): void {
  const configured = env.GITHUB_ALLOWED_REPOS?.trim();
  if (!configured) return;
  const allowed = configured
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const fullName = `${owner}/${repo}`.toLowerCase();
  if (allowed.length > 0 && !allowed.includes(fullName)) {
    throw new Error(
      `Repository "${owner}/${repo}" is not in GITHUB_ALLOWED_REPOS.`
    );
  }
}

async function githubFetch(
  env: OperationalToolsEnv,
  path: string,
  init: RequestInit = {},
  accept = "application/vnd.github+json"
): Promise<Response> {
  const token = env.GITHUB_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "GITHUB_TOKEN secret is not configured on the Worker. Add it via `wrangler secret put GITHUB_TOKEN`."
    );
  }
  const headers = new Headers(init.headers);
  headers.set("Accept", accept);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("User-Agent", "mizan-coding-opencode-agent");
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(`${GITHUB_API_BASE}${path}`, {
    ...init,
    headers
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `GitHub API ${init.method ?? "GET"} ${path} failed (${response.status}): ${detail.slice(0, 600)}`
    );
  }
  return response;
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Utf8(encoded: string): string {
  const clean = encoded.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function cloudflareFetch(
  env: OperationalToolsEnv,
  path: string,
  signal: AbortSignal
): Promise<unknown> {
  const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!cfToken || !accountId) {
    throw new Error(
      "`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` must be configured on the Worker to inspect Cloudflare Workers."
    );
  }
  const res = await fetch(
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(accountId)}${path}`,
    {
      method: "GET",
      signal,
      headers: {
        Authorization: `Bearer ${cfToken}`,
        "Content-Type": "application/json"
      }
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Cloudflare API GET ${path} failed (${res.status}): ${detail.slice(0, 500)}`
    );
  }
  const payload = (await res.json()) as { result?: unknown };
  return payload.result ?? payload;
}

function redactBindings(bindings: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(bindings)) return [];
  return bindings.map((item) => {
    if (typeof item !== "object" || item === null) return {};
    const record = item as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {
      name: record.name,
      type: record.type
    };
    if (typeof record.class_name === "string") {
      sanitized.class_name = record.class_name;
    }
    if (typeof record.script_name === "string") {
      sanitized.script_name = record.script_name;
    }
    if (typeof record.namespace_id === "string") {
      sanitized.namespace_id = record.namespace_id;
    }
    if (typeof record.bucket_name === "string") {
      sanitized.bucket_name = record.bucket_name;
    }
    if (
      record.type === "secret_text" ||
      record.type === "plain_text" ||
      "text" in record
    ) {
      sanitized.value = "[REDACTED_IN_SAFE_FRAME]";
    }
    return sanitized;
  });
}

function analyzeWorkerMetadata(
  workerName: string,
  settings: Record<string, unknown>,
  schedules: unknown
): {
  readonly workerName: string;
  readonly compatibilityDate: string | null;
  readonly compatibilityFlags: readonly string[];
  readonly bindingsCount: number;
  readonly observabilityEnabled: boolean;
  readonly findings: readonly string[];
  readonly suggestions: readonly string[];
} {
  const findings: string[] = [];
  const suggestions: string[] = [];
  const compatibilityDate =
    typeof settings.compatibility_date === "string"
      ? settings.compatibility_date
      : null;
  const compatibilityFlags = Array.isArray(settings.compatibility_flags)
    ? settings.compatibility_flags.map(String)
    : [];
  const bindings = redactBindings(settings.bindings);
  const observability =
    typeof settings.observability === "object" &&
    settings.observability !== null
      ? (settings.observability as Record<string, unknown>)
      : undefined;
  const observabilityEnabled = Boolean(observability?.enabled);

  if (!compatibilityDate) {
    findings.push("Missing `compatibility_date` in Worker settings.");
    suggestions.push(
      "Pin a recent `compatibility_date` (e.g. 2026-06-11) to ensure deterministic workerd runtime behavior."
    );
  } else if (compatibilityDate < "2025-01-01") {
    findings.push(`Outdated compatibility_date (${compatibilityDate}).`);
    suggestions.push(
      "Upgrade `compatibility_date` after staging verification to pick up modern runtime fixes and security defaults."
    );
  }

  if (!compatibilityFlags.includes("nodejs_compat")) {
    suggestions.push(
      "Consider enabling `nodejs_compat` if the Worker or its SDKs rely on Node.js built-ins."
    );
  }

  if (!observabilityEnabled) {
    findings.push("Worker observability logs are not enabled.");
    suggestions.push(
      'Enable `"observability": { "enabled": true }` in wrangler config for production diagnostics and error tracking.'
    );
  }

  const plainTextSecrets = bindings.filter(
    (b) =>
      b.type === "plain_text" &&
      typeof b.name === "string" &&
      /(?:TOKEN|SECRET|KEY|PASSWORD|AUTH)/i.test(b.name)
  );
  if (plainTextSecrets.length > 0) {
    findings.push(
      `Sensitive-looking binding(s) configured as plain_text instead of secret_text: ${plainTextSecrets.map((b) => b.name).join(", ")}.`
    );
    suggestions.push(
      "Migrate sensitive plain_text bindings to encrypted Wrangler secrets (`wrangler_secret_put`)."
    );
  }

  if (Array.isArray(schedules) && schedules.length > 0) {
    findings.push(`Configured with ${schedules.length} cron schedule(s).`);
  }

  if (findings.length === 0) {
    findings.push("No configuration anomalies detected.");
  }

  return {
    workerName,
    compatibilityDate,
    compatibilityFlags,
    bindingsCount: bindings.length,
    observabilityEnabled,
    findings,
    suggestions
  };
}

interface DeclaredOperationalTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: PiJSONSchema;
  readonly execute: (
    args: Record<string, unknown>,
    signal: AbortSignal
  ) => Promise<string>;
}

/**
 * Creates the GitHub, allowlisted Shell, and Deployment tools plugin for
 * OpenCode running inside the Cloudflare Durable Object.
 */
export function createOperationalToolsPlugin(
  workspace: Workspace,
  env: OperationalToolsEnv,
  agentId?: string
): Plugin.Plugin {
  const piTools = createPiTools({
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

  const runPiTool = async (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<string> => {
    const result = await piTools.execute(
      { id: crypto.randomUUID(), name, arguments: args },
      { abortSignal: signal }
    );
    const text = result.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n");
    if (result.isError) throw new Error(text || `${name} failed`);
    return text;
  };

  const tools: readonly DeclaredOperationalTool[] = [
    {
      name: "cloudflare_list_workers",
      description:
        "Safe Frame Read-Only: List all Cloudflare Workers in the account with compatibility dates, handlers, and modification timestamps.",
      parameters: {
        type: "object",
        properties: {}
      },
      async execute(_args, signal) {
        const result = await cloudflareFetch(env, "/workers/scripts", signal);
        const scripts = Array.isArray(result) ? result : [];
        return JSON.stringify(
          {
            mode: "safe-frame-read-only",
            count: scripts.length,
            workers: scripts.map((item: Record<string, unknown>) => ({
              id: item.id,
              createdOn: item.created_on,
              modifiedOn: item.modified_on,
              compatibilityDate: item.compatibility_date,
              compatibilityFlags: item.compatibility_flags,
              usageModel: item.usage_model,
              handlers: item.handlers,
              hasModules: item.has_modules
            }))
          },
          null,
          2
        );
      }
    },
    {
      name: "cloudflare_inspect_worker",
      description:
        "Safe Frame Read-Only: Inspect a Cloudflare Worker's settings, bindings (secrets automatically redacted), cron schedules, and recent deployments.",
      parameters: {
        type: "object",
        properties: {
          workerName: {
            type: "string",
            description: "Name of the Cloudflare Worker script to inspect."
          }
        },
        required: ["workerName"]
      },
      async execute(args, signal) {
        const workerName = assertSafeSegment(
          String(args.workerName ?? ""),
          "workerName"
        );
        const [settingsRaw, deploymentsRaw, schedulesRaw] = await Promise.all([
          cloudflareFetch(
            env,
            `/workers/scripts/${encodeURIComponent(workerName)}/settings`,
            signal
          ).catch((err: unknown) => ({
            error: err instanceof Error ? err.message : String(err)
          })),
          cloudflareFetch(
            env,
            `/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
            signal
          ).catch(() => null),
          cloudflareFetch(
            env,
            `/workers/scripts/${encodeURIComponent(workerName)}/schedules`,
            signal
          ).catch(() => null)
        ]);
        const settings =
          typeof settingsRaw === "object" && settingsRaw !== null
            ? (settingsRaw as Record<string, unknown>)
            : {};
        return JSON.stringify(
          {
            mode: "safe-frame-read-only",
            workerName,
            compatibilityDate: settings.compatibility_date ?? null,
            compatibilityFlags: settings.compatibility_flags ?? [],
            usageModel: settings.usage_model ?? null,
            observability: settings.observability ?? null,
            placement: settings.placement ?? null,
            bindings: redactBindings(settings.bindings),
            schedules: schedulesRaw,
            deployments: deploymentsRaw
          },
          null,
          2
        );
      }
    },
    {
      name: "cloudflare_analyze_worker",
      description:
        "Safe Frame Read-Only: Check and analyze one or all Cloudflare Workers in the account and generate security, runtime, and architecture improvement suggestions without modifying anything.",
      parameters: {
        type: "object",
        properties: {
          workerName: {
            type: "string",
            description:
              "Optional Cloudflare Worker name. If omitted, analyzes all Workers in the account."
          }
        }
      },
      async execute(args, signal) {
        const singleWorker =
          typeof args.workerName === "string" && args.workerName.trim()
            ? assertSafeSegment(args.workerName, "workerName")
            : undefined;

        const targetNames: string[] = [];
        if (singleWorker) {
          targetNames.push(singleWorker);
        } else {
          const listResult = await cloudflareFetch(
            env,
            "/workers/scripts",
            signal
          );
          if (Array.isArray(listResult)) {
            for (const item of listResult) {
              if (
                typeof item === "object" &&
                item !== null &&
                typeof (item as { id?: unknown }).id === "string"
              ) {
                targetNames.push((item as { id: string }).id);
              }
            }
          }
        }

        const reports = [];
        for (const name of targetNames) {
          const [settingsRaw, schedulesRaw] = await Promise.all([
            cloudflareFetch(
              env,
              `/workers/scripts/${encodeURIComponent(name)}/settings`,
              signal
            ).catch(() => ({})),
            cloudflareFetch(
              env,
              `/workers/scripts/${encodeURIComponent(name)}/schedules`,
              signal
            ).catch(() => [])
          ]);
          const settings =
            typeof settingsRaw === "object" && settingsRaw !== null
              ? (settingsRaw as Record<string, unknown>)
              : {};
          const schedules =
            typeof schedulesRaw === "object" &&
            schedulesRaw !== null &&
            "schedules" in schedulesRaw
              ? (schedulesRaw as { schedules?: unknown }).schedules
              : schedulesRaw;
          reports.push(analyzeWorkerMetadata(name, settings, schedules));
        }

        return JSON.stringify(
          {
            mode: "safe-frame-read-only",
            analyzedCount: reports.length,
            reports
          },
          null,
          2
        );
      }
    },
    {
      name: "github_read",
      description:
        "Read a file or directory listing from a GitHub repository branch or ref.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          path: {
            type: "string",
            description: "File or directory path inside the repository."
          },
          ref: {
            type: "string",
            description: "Optional branch, tag, or commit SHA."
          }
        },
        required: ["owner", "repo", "path"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        checkRepoAllowlist(env, owner, repo);
        const rawPath = String(args.path ?? "").trim().replace(/^\/+/, "");
        const encodedPath = rawPath
          ? rawPath
              .split("/")
              .map((part) => encodeURIComponent(part))
              .join("/")
          : "";
        const refQuery =
          typeof args.ref === "string" && args.ref.trim()
            ? `?ref=${encodeURIComponent(args.ref.trim())}`
            : "";
        const res = await githubFetch(
          env,
          `/repos/${owner}/${repo}/contents/${encodedPath}${refQuery}`,
          { signal }
        );
        const data: unknown = await res.json();
        if (Array.isArray(data)) {
          return JSON.stringify(
            data.map((entry: Record<string, unknown>) => ({
              name: entry.name,
              path: entry.path,
              type: entry.type,
              size: entry.size,
              sha: entry.sha
            })),
            null,
            2
          );
        }
        const file = data as Record<string, unknown>;
        if (file.type === "file" && typeof file.content === "string") {
          return JSON.stringify(
            {
              path: file.path,
              sha: file.sha,
              size: file.size,
              content: decodeBase64Utf8(file.content)
            },
            null,
            2
          );
        }
        return JSON.stringify(file, null, 2);
      }
    },
    {
      name: "github_write",
      description:
        "Safe Frame Mutating Action: Create, update, or delete a file in a GitHub repository branch. Strictly requires explicit user permission (`confirmed: true`).",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          path: {
            type: "string",
            description: "Path to the file in the repository."
          },
          branch: {
            type: "string",
            description: "Target branch name (prefer a feature branch)."
          },
          message: { type: "string", description: "Git commit message." },
          action: {
            type: "string",
            enum: ["upsert", "delete"],
            description: "Whether to create/update ('upsert') or 'delete'."
          },
          content: {
            type: "string",
            description: "UTF-8 file content when action is 'upsert'."
          },
          sha: {
            type: "string",
            description:
              "Optional blob SHA of the existing file (auto-resolved if omitted)."
          },
          confirmed: {
            type: "boolean",
            description:
              "Must be true after explicit user permission for this repository edit."
          }
        },
        required: ["owner", "repo", "path", "branch", "message"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        checkRepoAllowlist(env, owner, repo);
        const path = assertSafeRepoPath(String(args.path ?? ""));
        const branch = String(args.branch ?? "").trim();
        if (!branch) throw new Error("Branch name is required.");
        const message = String(args.message ?? "").trim();
        if (!message) throw new Error("Commit message is required.");
        const action = args.action === "delete" ? "delete" : "upsert";

        const gate = requireConfirmation(
          args.confirmed,
          `github_write (${action}) on ${owner}/${repo}@${branch}:${path} — "${message}"`
        );
        if (gate) return gate;

        const encodedPath = path
          .split("/")
          .map((part) => encodeURIComponent(part))
          .join("/");

        let sha =
          typeof args.sha === "string" && args.sha.trim()
            ? args.sha.trim()
            : undefined;
        if (!sha) {
          try {
            const existing = await githubFetch(
              env,
              `/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`,
              { signal }
            );
            const existingJson = (await existing.json()) as { sha?: string };
            sha = existingJson.sha;
          } catch {
            // File does not exist yet on this branch.
          }
        }

        if (action === "delete") {
          if (!sha) {
            throw new Error(
              `Cannot delete "${path}" on ${branch}: existing file SHA not found.`
            );
          }
          const res = await githubFetch(
            env,
            `/repos/${owner}/${repo}/contents/${encodedPath}`,
            {
              method: "DELETE",
              signal,
              body: JSON.stringify({ message, branch, sha })
            }
          );
          const result = (await res.json()) as {
            commit?: { sha?: string; html_url?: string };
          };
          return JSON.stringify(
            {
              status: "deleted",
              path,
              branch,
              commitSha: result.commit?.sha,
              url: result.commit?.html_url
            },
            null,
            2
          );
        }

        if (typeof args.content !== "string") {
          throw new Error("`content` string is required when action is 'upsert'.");
        }
        const res = await githubFetch(
          env,
          `/repos/${owner}/${repo}/contents/${encodedPath}`,
          {
            method: "PUT",
            signal,
            body: JSON.stringify({
              message,
              branch,
              content: encodeBase64Utf8(args.content),
              ...(sha ? { sha } : {})
            })
          }
        );
        const result = (await res.json()) as {
          content?: { sha?: string };
          commit?: { sha?: string; html_url?: string };
        };
        return JSON.stringify(
          {
            status: sha ? "updated" : "created",
            path,
            branch,
            blobSha: result.content?.sha,
            commitSha: result.commit?.sha,
            url: result.commit?.html_url
          },
          null,
          2
        );
      }
    },
    {
      name: "github_create_branch",
      description:
        "Safe Frame Mutating Action: Create a new branch in a GitHub repository from a base branch or ref. Requires explicit user permission (`confirmed: true`).",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          branch: { type: "string", description: "New branch name to create." },
          fromRef: {
            type: "string",
            description: "Base branch name (defaults to 'main')."
          },
          confirmed: {
            type: "boolean",
            description:
              "Must be true after explicit user permission to create the branch."
          }
        },
        required: ["owner", "repo", "branch"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        checkRepoAllowlist(env, owner, repo);
        const branch = String(args.branch ?? "")
          .trim()
          .replace(/^refs\/heads\//, "");
        const fromRef =
          typeof args.fromRef === "string" && args.fromRef.trim()
            ? args.fromRef.trim().replace(/^refs\/heads\//, "")
            : "main";
        if (!branch || branch.includes("..")) {
          throw new Error(`Invalid branch name "${branch}"`);
        }
        const gate = requireConfirmation(
          args.confirmed,
          `github_create_branch "${branch}" from "${fromRef}" in ${owner}/${repo}`
        );
        if (gate) return gate;
        const baseRes = await githubFetch(
          env,
          `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(fromRef)}`,
          { signal }
        );
        const baseData = (await baseRes.json()) as {
          object?: { sha?: string };
        };
        const baseSha = baseData.object?.sha;
        if (!baseSha) {
          throw new Error(`Could not resolve SHA for base branch "${fromRef}"`);
        }
        const createRes = await githubFetch(
          env,
          `/repos/${owner}/${repo}/git/refs`,
          {
            method: "POST",
            signal,
            body: JSON.stringify({
              ref: `refs/heads/${branch}`,
              sha: baseSha
            })
          }
        );
        const created = (await createRes.json()) as {
          ref?: string;
          object?: { sha?: string };
        };
        return JSON.stringify(
          {
            status: "created",
            branch,
            fromRef,
            ref: created.ref,
            sha: created.object?.sha ?? baseSha
          },
          null,
          2
        );
      }
    },
    {
      name: "github_create_pr",
      description:
        "Open a Pull Request on GitHub between a feature branch and base branch.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          title: { type: "string", description: "Pull Request title." },
          head: { type: "string", description: "Source branch name." },
          base: {
            type: "string",
            description: "Target base branch name (defaults to 'main')."
          },
          body: { type: "string", description: "Pull Request description." },
          draft: {
            type: "boolean",
            description: "Whether to open the PR as a draft."
          },
          confirmed: {
            type: "boolean",
            description:
              "Set to true after user confirms opening the Pull Request."
          }
        },
        required: ["owner", "repo", "title", "head"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        checkRepoAllowlist(env, owner, repo);
        const title = String(args.title ?? "").trim();
        const head = String(args.head ?? "").trim();
        const base =
          typeof args.base === "string" && args.base.trim()
            ? args.base.trim()
            : "main";
        if (!title || !head) {
          throw new Error("Both `title` and `head` are required.");
        }
        const gate = requireConfirmation(
          args.confirmed,
          `github_create_pr "${title}" (${head} -> ${base}) in ${owner}/${repo}`
        );
        if (gate) return gate;

        const res = await githubFetch(env, `/repos/${owner}/${repo}/pulls`, {
          method: "POST",
          signal,
          body: JSON.stringify({
            title,
            head,
            base,
            body: typeof args.body === "string" ? args.body : "",
            draft: Boolean(args.draft)
          })
        });
        const pr = (await res.json()) as {
          number?: number;
          html_url?: string;
          state?: string;
        };
        return JSON.stringify(
          {
            number: pr.number,
            url: pr.html_url,
            state: pr.state,
            head,
            base
          },
          null,
          2
        );
      }
    },
    {
      name: "github_list_files",
      description:
        "List the file structure of a GitHub repository on a branch or ref.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          ref: {
            type: "string",
            description: "Branch, tag, or commit SHA (defaults to 'main')."
          },
          path: {
            type: "string",
            description: "Optional directory prefix filter."
          },
          recursive: {
            type: "boolean",
            description: "List files recursively (defaults to true)."
          }
        },
        required: ["owner", "repo"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        checkRepoAllowlist(env, owner, repo);
        const ref =
          typeof args.ref === "string" && args.ref.trim()
            ? args.ref.trim()
            : "main";
        const recursive = args.recursive !== false;
        const prefix =
          typeof args.path === "string"
            ? args.path.trim().replace(/^\/+|\/+$/g, "")
            : "";
        const res = await githubFetch(
          env,
          `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}${recursive ? "?recursive=1" : ""}`,
          { signal }
        );
        const data = (await res.json()) as {
          sha?: string;
          truncated?: boolean;
          tree?: Array<{
            path?: string;
            type?: string;
            size?: number;
            sha?: string;
          }>;
        };
        const entries = (data.tree ?? [])
          .filter((item) =>
            prefix
              ? item.path === prefix || Boolean(item.path?.startsWith(`${prefix}/`))
              : true
          )
          .map((item) => ({
            path: item.path,
            type: item.type,
            size: item.size
          }));
        return JSON.stringify(
          {
            ref,
            sha: data.sha,
            truncated: Boolean(data.truncated),
            count: entries.length,
            files: entries
          },
          null,
          2
        );
      }
    },
    {
      name: "github_get_diff",
      description:
        "Fetch the git diff between a base branch (e.g. 'main') and a head branch or commit.",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          base: {
            type: "string",
            description: "Base branch or commit (defaults to 'main')."
          },
          head: {
            type: "string",
            description: "Head branch or commit to compare."
          }
        },
        required: ["owner", "repo", "head"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        checkRepoAllowlist(env, owner, repo);
        const base =
          typeof args.base === "string" && args.base.trim()
            ? args.base.trim()
            : "main";
        const head = String(args.head ?? "").trim();
        if (!head) throw new Error("`head` branch or ref is required.");
        const res = await githubFetch(
          env,
          `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
          { signal },
          "application/vnd.github.v3.diff"
        );
        return await res.text();
      }
    },
    {
      name: "run_shell_command",
      description:
        "Run an allowlisted command (`ls`, `cat`, `pwd`, `find`, `grep`, `head`, `tail`, `wc`, `stat`, `echo`, `git`, `node`, `npm`, `npx`, `python3`, `wrangler`). Read-only inspection commands (`pwd`, `ls`, `cat`, `git status`, `git diff`, `git log`) run immediately; mutating or sandbox commands require `confirmed: true`.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description:
              "Command to execute. Must start with an allowlisted executable."
          },
          cwd: {
            type: "string",
            description:
              "Working directory inside /workspace (defaults to '/workspace')."
          },
          timeoutSeconds: {
            type: "number",
            description:
              "Optional timeout in seconds (5 to 120, defaults to 60) when delegating to MizanDevSandbox."
          },
          background: {
            type: "boolean",
            description:
              "Set true for long-running servers/daemons so they start in background without exitCode 124 timeout."
          },
          confirmed: {
            type: "boolean",
            description:
              "Required for mutating or container commands (`git clone`, `node`, `npm`, `npx`, `python3`). Not required for read-only `pwd`, `ls`, `cat`, `git status`, `git diff`, `git log`."
          }
        },
        required: ["command"]
      },
      async execute(args, signal) {
        const command = String(args.command ?? "");
        const cwd =
          typeof args.cwd === "string" && args.cwd.trim()
            ? args.cwd.trim()
            : "/workspace";
        if (!cwd.startsWith("/workspace") || cwd.includes("..")) {
          throw new Error("`cwd` must stay inside /workspace.");
        }

        const validation = validateShellCommand(command);
        if (!validation.allowed || !validation.executable) {
          throw new Error(
            validation.reason ?? "Command rejected by allowlist policy."
          );
        }

        const [subcommand, ...rest] = validation.args;
        const isReadOnlyInspection =
          validation.executable === "pwd" ||
          validation.executable === "ls" ||
          validation.executable === "cat" ||
          (validation.executable === "git" &&
            (subcommand === "status" || subcommand === "diff" || subcommand === "log"));

        if (!isReadOnlyInspection) {
          const gate = requireConfirmation(
            args.confirmed,
            `run_shell_command: \`${command.trim()}\` (in ${cwd})`
          );
          if (gate) return gate;
        }

        await workspace.fs.mkdir(cwd, { recursive: true });

        switch (validation.executable) {
          case "pwd":
            return cwd;
          case "ls": {
            const target =
              subcommand && !subcommand.startsWith("-")
                ? subcommand.startsWith("/")
                  ? subcommand
                  : `${cwd.replace(/\/$/, "")}/${subcommand}`
                : cwd;
            return await runPiTool("ls", { path: target }, signal);
          }
          case "cat": {
            if (!subcommand) throw new Error("`cat` requires a file path.");
            const target = subcommand.startsWith("/")
              ? subcommand
              : `${cwd.replace(/\/$/, "")}/${subcommand}`;
            return await runPiTool("read", { path: target }, signal);
          }
          case "git": {
            if (subcommand === "status") {
              return await runPiTool(
                "exec",
                {
                  command: `import { status } from "ws:git"; export default async () => status({ dir: ${JSON.stringify(cwd)} });`
                },
                signal
              );
            }
            if (subcommand === "diff") {
              return await runPiTool(
                "exec",
                {
                  command: `import { diff } from "ws:git"; export default async () => diff({ dir: ${JSON.stringify(cwd)} });`
                },
                signal
              );
            }
            if (subcommand === "log") {
              return await runPiTool(
                "exec",
                {
                  command: `import { log } from "ws:git"; export default async () => log({ dir: ${JSON.stringify(cwd)}, depth: 10 });`
                },
                signal
              );
            }
            if (subcommand === "clone") {
              // Extract positional URL and optional target directory (skipping flags like --depth 1)
              const positional: string[] = [];
              for (let i = 0; i < rest.length; i++) {
                const tok = rest[i]!;
                if (tok === "--depth" || tok === "-b" || tok === "--branch") {
                  i++;
                  continue;
                }
                if (tok.startsWith("-")) continue;
                positional.push(tok);
              }
              const cloneUrl = positional[0];
              if (!cloneUrl) {
                throw new Error("`git clone` requires a repository HTTPS URL.");
              }
              const repoName =
                cloneUrl
                  .replace(/\.git$/i, "")
                  .split("/")
                  .filter(Boolean)
                  .pop() || "repo";
              const targetDir = positional[1]
                ? positional[1].startsWith("/")
                  ? positional[1]
                  : `${cwd.replace(/\/$/, "")}/${positional[1]}`
                : `${cwd.replace(/\/$/, "")}/${repoName}`;
              await workspace.fs.mkdir(targetDir, { recursive: true });
              return await runPiTool(
                "exec",
                {
                  command: `import { clone } from "ws:git"; export default async () => { await clone({ url: ${JSON.stringify(cloneUrl)}, dir: ${JSON.stringify(targetDir)}, depth: 1, singleBranch: true, noTags: true }); return "Cloned (shallow depth=1) into " + ${JSON.stringify(targetDir)}; };`
                },
                signal
              );
            }
            // Fall through to MizanDevSandbox if available for other git commands
            if (env.MIZAN_DEV_SANDBOX) {
              const mergedFiles = await collectWorkspaceFiles(workspace as never);
              const stub = env.MIZAN_DEV_SANDBOX.get(
                env.MIZAN_DEV_SANDBOX.idFromName("agent:" + (agentId ?? "default"))
              );
              const res = await stub.runCommand(command, mergedFiles, {
                cwd,
                timeoutSeconds:
                  typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : 60,
                background: Boolean(args.background)
              });
              await applySandboxFilesToWorkspace(workspace as never, res.files);
              return JSON.stringify(
                {
                  status: res.status,
                  exitCode: res.exitCode,
                  stdout: res.stdout,
                  stderr: res.stderr
                },
                null,
                2
              );
            }
            return `For remote git branch/commit/PR operations in Workers, use github_create_branch, github_write, github_create_pr, or github_get_diff.`;
          }
          case "find":
          case "grep":
          case "head":
          case "tail":
          case "wc":
          case "stat":
          case "echo":
          case "node":
          case "npm":
          case "npx":
          case "python3": {
            if (env.MIZAN_DEV_SANDBOX) {
              const mergedFiles = await collectWorkspaceFiles(workspace as never);
              const stub = env.MIZAN_DEV_SANDBOX.get(
                env.MIZAN_DEV_SANDBOX.idFromName("agent:" + (agentId ?? "default"))
              );
              const res = await stub.runCommand(command, mergedFiles, {
                cwd,
                timeoutSeconds:
                  typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : 60,
                background: Boolean(args.background)
              });
              const persisted = await applySandboxFilesToWorkspace(
                workspace as never,
                res.files
              );
              return JSON.stringify(
                {
                  status: res.status,
                  exitCode: res.exitCode,
                  timedOut: res.timedOut,
                  cwd: res.cwd,
                  stdout: res.stdout,
                  stderr: res.stderr,
                  persistedToWorkspaceCount: persisted.length
                },
                null,
                2
              );
            }
            return `MIZAN_DEV_SANDBOX binding is not available; use \`linux_exec\` or \`exec\` tool instead.`;
          }
          case "wrangler":
            return `Use \`wrangler_deploy\`, \`wrangler_secret_put\`, or \`trigger_github_action\` for Cloudflare Worker deployments.`;
        }
      }
    },
    {
      name: "wrangler_deploy",
      description:
        "Deploy a Cloudflare Worker or trigger its deployment workflow. Always requires explicit user confirmation (`confirmed: true`).",
      parameters: {
        type: "object",
        properties: {
          workerName: {
            type: "string",
            description: "Target Cloudflare Worker name."
          },
          owner: {
            type: "string",
            description:
              "Optional GitHub owner if deploying via GitHub Actions workflow dispatch."
          },
          repo: {
            type: "string",
            description:
              "Optional GitHub repo if deploying via GitHub Actions workflow dispatch."
          },
          workflowId: {
            type: "string",
            description:
              "Optional GitHub workflow filename or ID (e.g. 'deploy.yml')."
          },
          ref: {
            type: "string",
            description: "Git branch or ref to deploy (defaults to 'main')."
          },
          confirmed: {
            type: "boolean",
            description:
              "Must be true after explicit user confirmation to deploy."
          }
        },
        required: ["workerName"]
      },
      async execute(args, signal) {
        const workerName = assertSafeSegment(
          String(args.workerName ?? ""),
          "workerName"
        );
        const ref =
          typeof args.ref === "string" && args.ref.trim()
            ? args.ref.trim()
            : "main";
        const gate = requireConfirmation(
          args.confirmed,
          `wrangler_deploy for worker "${workerName}" (ref: ${ref})`
        );
        if (gate) return gate;

        if (
          typeof args.owner === "string" &&
          typeof args.repo === "string" &&
          typeof args.workflowId === "string"
        ) {
          const owner = assertSafeSegment(args.owner, "owner");
          const repo = assertSafeSegment(args.repo, "repo");
          const workflowId = assertSafeSegment(args.workflowId, "workflowId");
          checkRepoAllowlist(env, owner, repo);
          await githubFetch(
            env,
            `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`,
            {
              method: "POST",
              signal,
              body: JSON.stringify({
                ref,
                inputs: { worker: workerName }
              })
            }
          );
          return JSON.stringify(
            {
              status: "dispatched",
              mode: "github_actions",
              workerName,
              repository: `${owner}/${repo}`,
              workflowId,
              ref
            },
            null,
            2
          );
        }

        const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
        const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
        if (!cfToken || !accountId) {
          throw new Error(
            "Cloudflare deployment requires either GitHub workflow parameters (`owner`, `repo`, `workflowId`) with `GITHUB_TOKEN`, or `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` configured on the Worker."
          );
        }

        const res = await fetch(
          `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
          {
            method: "GET",
            signal,
            headers: {
              Authorization: `Bearer ${cfToken}`,
              "Content-Type": "application/json"
            }
          }
        );
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          throw new Error(
            `Cloudflare Workers API check failed (${res.status}): ${detail.slice(0, 400)}`
          );
        }
        const data: unknown = await res.json();
        return JSON.stringify(
          {
            status: "verified",
            workerName,
            deployments: data
          },
          null,
          2
        );
      }
    },
    {
      name: "trigger_github_action",
      description:
        "Trigger a GitHub Actions `workflow_dispatch` event on a repository branch. Requires explicit user confirmation (`confirmed: true`).",
      parameters: {
        type: "object",
        properties: {
          owner: { type: "string", description: "GitHub repository owner." },
          repo: { type: "string", description: "GitHub repository name." },
          workflowId: {
            type: "string",
            description: "Workflow file name (e.g. 'deploy.yml') or numeric ID."
          },
          ref: {
            type: "string",
            description: "Branch or tag ref (defaults to 'main')."
          },
          inputs: {
            type: "object",
            description: "Optional key/value workflow_dispatch inputs."
          },
          confirmed: {
            type: "boolean",
            description:
              "Must be true after explicit user confirmation to trigger the workflow."
          }
        },
        required: ["owner", "repo", "workflowId"]
      },
      async execute(args, signal) {
        const owner = assertSafeSegment(String(args.owner ?? ""), "owner");
        const repo = assertSafeSegment(String(args.repo ?? ""), "repo");
        const workflowId = assertSafeSegment(
          String(args.workflowId ?? ""),
          "workflowId"
        );
        checkRepoAllowlist(env, owner, repo);
        const ref =
          typeof args.ref === "string" && args.ref.trim()
            ? args.ref.trim()
            : "main";

        const gate = requireConfirmation(
          args.confirmed,
          `trigger_github_action "${workflowId}" on ${owner}/${repo}@${ref}`
        );
        if (gate) return gate;

        const inputs =
          typeof args.inputs === "object" && args.inputs !== null
            ? args.inputs
            : {};

        await githubFetch(
          env,
          `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`,
          {
            method: "POST",
            signal,
            body: JSON.stringify({ ref, inputs })
          }
        );
        return JSON.stringify(
          {
            status: "dispatched",
            owner,
            repo,
            workflowId,
            ref
          },
          null,
          2
        );
      }
    },
    {
      name: "wrangler_secret_put",
      description:
        "Bind or rotate a secret on a Cloudflare Worker from an approved server environment variable. Never passes plaintext secrets in chat. Requires `confirmed: true`.",
      parameters: {
        type: "object",
        properties: {
          workerName: {
            type: "string",
            description: "Target Cloudflare Worker script name."
          },
          secretName: {
            type: "string",
            description: "Name of the secret binding to set on the Worker."
          },
          sourceEnvKey: {
            type: "string",
            description:
              "Name of the server-side environment variable holding the secret value."
          },
          confirmed: {
            type: "boolean",
            description:
              "Must be true after explicit user confirmation to update the Worker secret."
          }
        },
        required: ["workerName", "secretName", "sourceEnvKey"]
      },
      async execute(args, signal) {
        const workerName = assertSafeSegment(
          String(args.workerName ?? ""),
          "workerName"
        );
        const secretName = assertSafeSegment(
          String(args.secretName ?? ""),
          "secretName"
        );
        const sourceEnvKey = assertSafeSegment(
          String(args.sourceEnvKey ?? ""),
          "sourceEnvKey"
        );

        const gate = requireConfirmation(
          args.confirmed,
          `wrangler_secret_put "${secretName}" on worker "${workerName}" (from server env ${sourceEnvKey})`
        );
        if (gate) return gate;

        const cfToken = env.CLOUDFLARE_API_TOKEN?.trim();
        const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
        if (!cfToken || !accountId) {
          throw new Error(
            "`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` must be configured on the Worker to manage Worker secrets."
          );
        }
        const envRecord = env as Record<string, unknown>;
        const secretValue = envRecord[sourceEnvKey];
        if (typeof secretValue !== "string" || !secretValue) {
          throw new Error(
            `Server environment variable "${sourceEnvKey}" is not set or empty.`
          );
        }

        const res = await fetch(
          `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/secrets`,
          {
            method: "PUT",
            signal,
            headers: {
              Authorization: `Bearer ${cfToken}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              name: secretName,
              text: secretValue,
              type: "secret_text"
            })
          }
        );
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          throw new Error(
            `Cloudflare secret update failed (${res.status}): ${detail.slice(0, 400)}`
          );
        }
        return JSON.stringify(
          {
            status: "updated",
            workerName,
            secretName
          },
          null,
          2
        );
      }
    }
  ];

  return {
    id: "mizan.operational-tools",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        for (const tool of tools) {
          editor.add({
            name: tool.name,
            description: tool.description,
            input: tool.parameters,
            options: { codemode: false },
            async execute(input, context) {
              const args =
                typeof input === "object" && input !== null
                  ? (input as Record<string, unknown>)
                  : {};
              const content = await tool.execute(args, context.signal);
              return { content };
            }
          });
        }
      });
    }
  };
}
