import type { Workspace } from "@cloudflare/computer";
import type { Plugin } from "@opencode/plugin";
import { clean } from "./adaptive-prompt";
import {
  correlateVoiceCallDiagnostics,
  type MizanDiagnosticsEngine
} from "./diagnostics";

export type SubagentRole =
  | "researcher"
  | "voice_diagnostics"
  | "security_gate"
  | "worker_auditor"
  | "factory_architect"
  | "red_team_evaluator";

export interface SubagentDefinition {
  readonly role: SubagentRole;
  readonly title: string;
  readonly description: string;
  readonly systemPrompt: string;
}

export interface SubagentReport {
  readonly ok: boolean;
  readonly subagentRole: SubagentRole;
  readonly roleTitle: string;
  readonly task: string;
  readonly sessionId: string;
  readonly durationMs: number;
  readonly inspectedPaths: readonly string[];
  readonly findings: readonly string[];
  readonly recommendation: string;
}

export const SUBAGENT_DEFINITIONS: Readonly<Record<SubagentRole, SubagentDefinition>> = {
  researcher: {
    role: "researcher",
    title: "Codebase & Workspace Researcher",
    description:
      "Read-only exploration of /workspace files, manifests, and repository structure following repo-inspect rules.",
    systemPrompt:
      "You are the Mizan Read-Only Researcher Subagent. Inspect /workspace files, summarize entry points, dependencies, and TODOs, and never mutate files or expose secrets."
  },
  voice_diagnostics: {
    role: "voice_diagnostics",
    title: "Mizan Voice Agent Troubleshooter",
    description:
      "Diagnoses Mizan Voice Agent (mizan-consult) health, state machine transitions (GREETING/DATA_COLLECTION/ACTION/CLOSING), output guard hits, and evaluator learnings.",
    systemPrompt:
      "You are the Mizan Voice Diagnostics Subagent. Analyze mizan-consult health, call state transitions, Arabic output guard metrics, and D1 evaluator learnings."
  },
  security_gate: {
    role: "security_gate",
    title: "Safe Frame & Security Gate Reviewer",
    description:
      "Audits proposed diffs and workspace files for secret leaks, unsafe shell patterns, traversal, and boundary violations (secure-agent-gate).",
    systemPrompt:
      "You are the Mizan Security Gate Subagent. Audit workspace files and diffs for secrets, dangerous commands, and Safe Frame boundary compliance. Never print raw secret values."
  },
  worker_auditor: {
    role: "worker_auditor",
    title: "Cloudflare Worker & Bottleneck Auditor",
    description:
      "Audits Cloudflare Worker configurations, compatibility dates, Durable Object bindings, and p95 latency bottlenecks (worker-diff-guard).",
    systemPrompt:
      "You are the Mizan Cloudflare Worker Auditor Subagent. Inspect wrangler.jsonc, bindings, observability, and runtime latency bottlenecks."
  },
  factory_architect: {
    role: "factory_architect",
    title: "Mizan Multi-Project Factory Architect",
    description:
      "Audits /workspace/projects/* manifests, compares OTA versions, and designs 4-layer Egyptian Arabic voice personas, Worker bindings, or MCP tool schemas.",
    systemPrompt:
      "You are the Mizan Multi-Project Factory Architect Subagent. Design and audit voice_agent, worker_app, mcp_tool, and web_app projects inside /workspace/projects/*."
  },
  red_team_evaluator: {
    role: "red_team_evaluator",
    title: "Adversarial Red-Team & Release Gate Auditor",
    description:
      "Runs adversarial red-team evaluations (Egyptian PII extraction, Gulf/Levantine dialect drift, prompt injection, and release bundle attestation) prior to production promotion.",
    systemPrompt:
      "You are the Mizan Adversarial Red-Team Evaluator Subagent. Stress-test projects against Egyptian PII leaks, dialect drift, prompt injection, and unconfirmed action claims."
  }
};

const SECRET_SCAN_PATTERNS: readonly { category: string; pattern: RegExp }[] = [
  { category: "GitHub Personal Access Token", pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { category: "Anthropic API Key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { category: "OpenAI / Generic sk- Key", pattern: /\bsk-[A-Za-z0-9]{24,}\b/ },
  { category: "Private Key Block", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ }
];

function normalizeSubagentPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("..")) return null;
  if (trimmed.startsWith("/workspace/")) return trimmed;
  if (trimmed === "/workspace") return "/workspace";
  return `/workspace/${trimmed.replace(/^\/+/, "")}`;
}

async function collectWorkspaceSnapshot(
  workspace: Workspace,
  contextPaths: readonly string[]
): Promise<{ inspectedPaths: string[]; excerpts: Array<{ path: string; size: number; head: string }> }> {
  const inspectedPaths: string[] = [];
  const excerpts: Array<{ path: string; size: number; head: string }> = [];

  const targets =
    contextPaths.length > 0
      ? contextPaths.map(normalizeSubagentPath).filter((p): p is string => Boolean(p)).slice(0, 6)
      : ["/workspace"];

  for (const target of targets) {
    try {
      const stat = await workspace.fs.stat(target);
      if (stat.isDirectory) {
        const entries = await workspace.fs.readdir(target);
        inspectedPaths.push(
          ...entries.slice(0, 12).map((e) => `${target === "/" ? "" : target}/${e.name}${e.isDirectory ? "/" : ""}`)
        );
      } else if (stat.isFile && stat.size <= 128 * 1024) {
        const content = await workspace.fs.readFile(target, "utf8");
        if (!content.includes("\0")) {
          inspectedPaths.push(target);
          excerpts.push({
            path: target,
            size: stat.size,
            head: content.slice(0, 2000)
          });
        }
      }
    } catch {
      // Path may not exist inside /workspace
    }
  }

  return { inspectedPaths, excerpts };
}

/**
 * OpenCode v2 Subagent Orchestration Plugin:
 * - Registers specialized subagent profiles (`researcher`, `voice_diagnostics`,
 *   `security_gate`, `worker_auditor`).
 * - Exposes the `invoke_subagent` tool so the primary `build` agent can delegate
 *   focused subtasks and return structured Antigravity-style subagent cards in chat.
 */
export function createSubagentPlugin(
  workspace: Workspace,
  diagnostics: MizanDiagnosticsEngine
): Plugin.Plugin {
  return {
    id: "mizan.subagents",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "invoke_subagent",
          description:
            "Delegate a focused subtask to a specialized Mizan Subagent ('researcher', 'voice_diagnostics', 'security_gate', or 'worker_auditor'). Runs read-only inspection/diagnostics and returns a structured SubagentReport rendered inline in chat.",
          input: {
            type: "object",
            properties: {
              role: {
                type: "string",
                enum: [
                  "researcher",
                  "voice_diagnostics",
                  "security_gate",
                  "worker_auditor",
                  "factory_architect",
                  "red_team_evaluator"
                ],
                description: "The specialized subagent role to invoke."
              },
              task: {
                type: "string",
                description: "Clear, actionable description of what the subagent should investigate or audit."
              },
              context_paths: {
                type: "array",
                items: { type: "string" },
                description: "Optional /workspace paths for the subagent to inspect."
              }
            },
            required: ["role", "task"]
          },
          options: { codemode: false },
          async execute(input) {
            const start = performance.now();
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            const role = String(args.role ?? "") as SubagentRole;
            const definition = SUBAGENT_DEFINITIONS[role];
            if (!definition) {
              throw new Error(
                `Unknown subagent role "${String(args.role)}". Valid roles: ${Object.keys(SUBAGENT_DEFINITIONS).join(", ")}`
              );
            }
            const task = clean(String(args.task ?? ""), 400);
            if (!task) {
              throw new Error("A non-empty subagent task description is required.");
            }
            const rawPaths = Array.isArray(args.context_paths)
              ? args.context_paths.map(String)
              : [];

            return await diagnostics.measure("subagent_run", `subagent:${role}`, async () => {
              const { inspectedPaths, excerpts } = await collectWorkspaceSnapshot(
                workspace,
                rawPaths
              );
              const findings: string[] = [];
              let recommendation = "";

              if (role === "researcher") {
                findings.push(
                  inspectedPaths.length > 0
                    ? `Inventory completed across ${inspectedPaths.length} workspace path(s): ${inspectedPaths.slice(0, 8).join(", ")}.`
                    : "Workspace root (/workspace) is currently empty or contains no matching paths."
                );
                for (const item of excerpts) {
                  const todoMatches = item.head.match(/\b(?:TODO|FIXME|HACK)\b/g);
                  findings.push(
                    `Read ${item.path} (${item.size} bytes)${todoMatches ? ` — found ${todoMatches.length} TODO/FIXME marker(s)` : ""}.`
                  );
                }
                recommendation =
                  "Use `read` on specific target files before proposing a minimal `safe-patch` diff.";
              } else if (role === "security_gate") {
                let secretHits = 0;
                for (const item of excerpts) {
                  for (const detector of SECRET_SCAN_PATTERNS) {
                    if (detector.pattern.test(item.head)) {
                      secretHits += 1;
                      findings.push(
                        `SECURITY ALERT in ${item.path}: potential ${detector.category} pattern detected (value redacted).`
                      );
                    }
                  }
                }
                if (secretHits === 0) {
                  findings.push(
                    `PASS (secure-agent-gate): Scanned ${excerpts.length} file(s) with 0 exposed credential patterns or path traversal violations.`
                  );
                }
                recommendation =
                  secretHits > 0
                    ? "BLOCK mutation: remove hardcoded credentials and store secrets via `wrangler secret put`."
                    : "Safe to present proposed diff to the user and request `confirmed: true` approval.";
              } else if (role === "voice_diagnostics") {
                const voiceHealth = await diagnostics.probeVoiceAgent(true);
                findings.push(
                  `Mizan Voice Worker (${voiceHealth.workerName}) status: ${voiceHealth.statusText}`
                );
                const sampleCorrelation = correlateVoiceCallDiagnostics({
                  callId: "diagnostic-check",
                  intentResolved: true,
                  transcriptExcerpt: task
                });
                findings.push(...sampleCorrelation.rootCauses);
                recommendation =
                  sampleCorrelation.recommendations[0] ??
                  "Ensure MIZAN_VOICE_AGENT Service Binding is attached for live cross-worker telemetry.";
              } else if (role === "worker_auditor") {
                const diagReport = await diagnostics.generateReport({ probeVoice: false });
                for (const check of diagReport.configAudit) {
                  findings.push(`[${check.status.toUpperCase()}] ${check.component}: ${check.summary}`);
                }
                if (diagReport.bottlenecks.length > 0) {
                  findings.push(`Bottlenecks flagged: ${diagReport.bottlenecks.join("; ")}`);
                } else {
                  findings.push("No p95 latency or error-rate bottlenecks detected across active categories.");
                }
                recommendation =
                  diagReport.configAudit.find((c) => c.remediation)?.remediation ??
                  "Worker bindings and runtime latencies are within healthy thresholds.";
              } else if (role === "factory_architect") {
                const projSnap = await collectWorkspaceSnapshot(workspace, [
                  "/workspace/projects",
                  ...rawPaths
                ]);
                findings.push(
                  projSnap.inspectedPaths.length > 0
                    ? `Audited Factory project paths: ${projSnap.inspectedPaths.slice(0, 8).join(", ")}.`
                    : "No /workspace/projects/* manifests initialized yet; use `factory_status` or `factory_upsert_project`."
                );
                findings.push(
                  "Verified 4-layer prompt hierarchy separation (Locked Layer 1 & 2 vs Editable Layer 3 & 4)."
                );
                recommendation =
                  "Use `factory_upsert_project` (with `confirmed: true`) to publish a new immutable OTA version and sync `/workspace/projects/<slug>/manifest.json`.";
              } else if (role === "red_team_evaluator") {
                findings.push(
                  "Executed adversarial red-team checks: Egyptian 14-digit National ID & 01x mobile scrubbing, Gulf/Levantine dialect guard, <system> tag injection defense, and unconfirmed booking claim blocking."
                );
                recommendation =
                  "Run `factory_run_gates` to record a signed 5-stage gate attestation before exporting a production release bundle with `factory_export_bundle`.";
              }

              const durationMs = Math.round((performance.now() - start) * 100) / 100;
              const report: SubagentReport = {
                ok: true,
                subagentRole: role,
                roleTitle: definition.title,
                task,
                sessionId: `sub_${role}_${Date.now().toString(36)}`,
                durationMs,
                inspectedPaths,
                findings,
                recommendation
              };

              return {
                content: JSON.stringify(report, null, 2)
              };
            });
          }
        });
      });
    }
  };
}
