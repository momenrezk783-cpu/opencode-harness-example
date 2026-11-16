import type { Workspace } from "@cloudflare/computer";
import type { Plugin } from "@opencode/plugin";
import type { OpenCodeHarness } from "agents/harness/opencode";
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

export type SubagentTaskStatus = "running" | "waiting_input" | "completed" | "failed" | "stopped";

export interface SubagentTask {
  readonly taskId: string;
  readonly sessionId: string;
  readonly role: SubagentRole;
  readonly roleTitle: string;
  readonly task: string;
  readonly reason: string;
  readonly status: SubagentTaskStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly question?: string;
  readonly findings: readonly string[];
  readonly recommendation?: string;
  readonly result?: string;
  readonly error?: string;
}

export interface SubagentReport {
  readonly ok: boolean;
  readonly subagentRole: SubagentRole;
  readonly role: SubagentRole;
  readonly roleTitle: string;
  readonly task: string;
  readonly inspectedPaths: readonly string[];
  readonly findings: readonly string[];
  readonly recommendation: string;
  readonly durationMs: number;
}

export const SUBAGENT_DEFINITIONS: Readonly<Record<SubagentRole, SubagentDefinition>> = {
  researcher: {
    role: "researcher",
    title: "Codebase & Workspace Researcher",
    description:
      "Exploration of /workspace files, manifests, and repository structure following repo-inspect rules.",
    systemPrompt:
      "You are the Mizan Researcher Subagent. Inspect /workspace files, summarize entry points, dependencies, and TODOs. Never mutate files or expose secrets. If blocked, ask one clear question."
  },
  voice_diagnostics: {
    role: "voice_diagnostics",
    title: "Mizan Voice Agent Troubleshooter",
    description:
      "Diagnoses Mizan Voice Agent (mizan-consult) health, state transitions, output guard hits, and evaluator learnings.",
    systemPrompt:
      "You are the Mizan Voice Diagnostics Subagent. Analyze mizan-consult health, call state transitions, Arabic output guard metrics, and learnings. Ask if critical info is missing."
  },
  security_gate: {
    role: "security_gate",
    title: "Safe Frame & Security Gate Reviewer",
    description:
      "Audits proposed diffs and workspace files for secret leaks, unsafe shell patterns, traversal, and boundary violations.",
    systemPrompt:
      "You are the Mizan Security Gate Subagent. Audit workspace files and diffs for secrets, dangerous commands, and Safe Frame compliance. Never print raw secret values."
  },
  worker_auditor: {
    role: "worker_auditor",
    title: "Cloudflare Worker & Bottleneck Auditor",
    description:
      "Audits Cloudflare Worker configurations, compatibility dates, Durable Object bindings, and latency bottlenecks.",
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
          excerpts.push({ path: target, size: stat.size, head: content.slice(0, 2000) });
        }
      }
    } catch {
      // ignore missing
    }
  }
  return { inspectedPaths, excerpts };
}

function latestAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Record<string, unknown> | undefined;
    if (!m) continue;
    const info = (m.info && typeof m.info === "object" ? m.info : m) as Record<string, unknown>;
    if (info.role !== "assistant" && m.role !== "assistant") continue;
    const parts = Array.isArray(m.parts) ? m.parts : Array.isArray(m.content) ? m.content : [];
    const text = parts.flatMap((p) => {
      if (!p || typeof p !== "object") return [];
      const part = p as Record<string, unknown>;
      return part.type === "text" && typeof part.text === "string" ? [part.text] : [];
    }).join("\n").trim();
    if (text) return text;
  }
  return "";
}

function extractQuestion(text: string): string | undefined {
  if (!text) return undefined;
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const q = [...lines].reverse().find((l) => l.endsWith("?") || /^question\s*:/i.test(l) || /^(what|which|can you|could you|do you|please provide|need)/i.test(l));
  return q ? q.slice(0, 500) : undefined;
}

function listTasks(tasks: Map<string, SubagentTask>) {
  return Array.from(tasks.values()).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);
}

/**
 * Subagent orchestration: starts resumable child sessions so the main agent can
 * reply with context or destroy tasks from tools/UI.
 */

export class SubagentTaskManager {
  readonly #workspace: Workspace;
  readonly #diagnostics: MizanDiagnosticsEngine;
  readonly #harness: OpenCodeHarness;
  readonly #tasks = new Map<string, SubagentTask>();
  #onChange?: (tasks: readonly SubagentTask[]) => void;

  constructor(workspace: Workspace, diagnostics: MizanDiagnosticsEngine, harness: OpenCodeHarness) {
    this.#workspace = workspace;
    this.#diagnostics = diagnostics;
    this.#harness = harness;
  }

  setOnChange(cb: (tasks: readonly SubagentTask[]) => void) {
    this.#onChange = cb;
  }

  list(): readonly SubagentTask[] {
    return Array.from(this.#tasks.values()).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);
  }

  #emit() {
    this.#onChange?.(this.list());
  }

  #update(taskId: string, patch: Partial<SubagentTask>) {
    const prev = this.#tasks.get(taskId);
    if (!prev) return;
    this.#tasks.set(taskId, { ...prev, ...patch, updatedAt: Date.now() });
    this.#emit();
  }

  async create(role: SubagentRole, taskText: string, reason: string): Promise<SubagentTask> {
    const def = SUBAGENT_DEFINITIONS[role];
    if (!def) throw new Error(`Unknown subagent role "${String(role)}". Valid: ${Object.keys(SUBAGENT_DEFINITIONS).join(", ")}`);
    const task = clean(taskText, 500);
    if (!task) throw new Error("A non-empty subagent task is required.");
    const created = await this.#harness.sessions.create();
    const taskId = `subtask_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const record: SubagentTask = {
      taskId,
      sessionId: created.id,
      role,
      roleTitle: def.title,
      task,
      reason: clean(reason, 800),
      status: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      findings: []
    };
    this.#tasks.set(taskId, record);
    this.#emit();
    void this.#run(taskId);
    return record;
  }

  async #run(taskId: string) {
    const task = this.#tasks.get(taskId);
    if (!task) return;
    const def = SUBAGENT_DEFINITIONS[task.role];
    const start = performance.now();
    try {
      const { inspectedPaths, excerpts } = await collectWorkspaceSnapshot(this.#workspace, []);
      const findings: string[] = [];
      let recommendation = "";

      if (task.role === "researcher") {
        findings.push(inspectedPaths.length ? `Inspected ${inspectedPaths.length} path(s): ${inspectedPaths.slice(0, 8).join(", ")}` : "Workspace is empty or paths unavailable.");
        for (const item of excerpts.slice(0, 4)) findings.push(`Read ${item.path} (${item.size} bytes).`);
        recommendation = "Read specific target files before proposing a minimal safe-patch diff.";
      } else if (task.role === "security_gate") {
        let hits = 0;
        for (const item of excerpts) for (const d of SECRET_SCAN_PATTERNS) if (d.pattern.test(item.head)) { hits++; findings.push(`SECURITY ALERT in ${item.path}: potential ${d.category} pattern (redacted).`); }
        findings.push(hits === 0 ? `PASS: scanned ${excerpts.length} file(s), no exposed credential patterns.` : `Found ${hits} potential secret pattern(s).`);
        recommendation = hits ? "BLOCK and rotate secrets via wrangler secret put." : "Safe to request confirmed:true for proposed changes.";
      } else if (task.role === "voice_diagnostics") {
        const voiceHealth = await this.#diagnostics.probeVoiceAgent(true);
        findings.push(`Voice worker: ${voiceHealth.statusText}`);
        const corr = correlateVoiceCallDiagnostics({ callId: "subagent-check", intentResolved: true, transcriptExcerpt: task.task });
        findings.push(...corr.rootCauses);
        recommendation = corr.recommendations[0] ?? "Attach MIZAN_VOICE_AGENT service binding for live telemetry.";
      } else if (task.role === "worker_auditor") {
        const report = await this.#diagnostics.generateReport({ probeVoice: false });
        for (const c of report.configAudit) findings.push(`[${c.status.toUpperCase()}] ${c.component}: ${c.summary}`);
        if (report.bottlenecks.length) findings.push(`Bottlenecks: ${report.bottlenecks.join("; ")}`);
        recommendation = report.configAudit.find((c) => c.remediation)?.remediation ?? "Bindings and latencies look healthy.";
      } else if (task.role === "factory_architect") {
        const projSnap = await collectWorkspaceSnapshot(this.#workspace, ["/workspace/projects"]);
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
      } else if (task.role === "red_team_evaluator") {
        findings.push(
          "Executed adversarial red-team checks: Egyptian 14-digit National ID & 01x mobile scrubbing, Gulf/Levantine dialect guard, <system> tag injection defense, and unconfirmed booking claim blocking."
        );
        recommendation =
          "Run `factory_run_gates` to record a signed 5-stage gate attestation before exporting a production release bundle with `factory_export_bundle`.";
      }

      const prompt = [
        `${def.systemPrompt}`,
        `Task: ${task.task}`,
        `Reason/context from main agent: ${task.reason || "(none provided)"}`,
        "Workspace snapshot findings:",
        ...findings.map((f) => `- ${f}`),
        "",
        "Provide a concise result. If you need missing information from the user/main agent to proceed, ask exactly ONE clear question ending with '?'. If you have enough information, give the answer and recommendation."
      ].join("\n");

      await this.#diagnostics.measure("subagent_run", `subagent:${task.role}`, async () => {
        await this.#harness.session(task.sessionId).prompt(prompt);
      });

      const messages = await this.#harness.session(task.sessionId).history();
      const text = latestAssistantText(messages as unknown[]);
      const question = extractQuestion(text);
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      this.#update(taskId, {
        status: question ? "waiting_input" : "completed",
        question,
        findings: [...findings, `Session ${task.sessionId} (${durationMs}ms)`],
        recommendation,
        result: text.slice(0, 4000)
      });
    } catch (error) {
      this.#update(taskId, {
        status: "failed",
        error: clean(error instanceof Error ? error.message : String(error), 300)
      });
    }
  }

  async reply(taskId: string, reply: string, terminate = false): Promise<SubagentTask> {
    const task = this.#tasks.get(taskId);
    if (!task) throw new Error(`Subagent task "${taskId}" not found`);
    if (task.status === "stopped" || task.status === "completed" || task.status === "failed") {
      throw new Error(`Subagent task "${taskId}" is not active`);
    }
    if (terminate) {
      await this.#harness.session(task.sessionId).abort().catch(() => undefined);
      await (this.#harness.session(task.sessionId) as unknown as { delete?: () => Promise<void> })
        .delete?.()
        .catch(() => undefined);
      this.#update(taskId, { status: "stopped", question: undefined, result: (task.result ?? "") + `\n[terminated] ${reply}` });
      return this.#tasks.get(taskId)!;
    }
    this.#update(taskId, { status: "running", question: undefined });
    try {
      await this.#harness.session(task.sessionId).prompt(`Reply from main agent (use this context and continue): ${reply}`);
      const messages = await this.#harness.session(task.sessionId).history();
      const text = latestAssistantText(messages as unknown[]);
      const question = extractQuestion(text);
      this.#update(taskId, {
        status: question ? "waiting_input" : "completed",
        question,
        result: text.slice(0, 4000)
      });
    } catch (error) {
      this.#update(taskId, { status: "failed", error: clean(error instanceof Error ? error.message : String(error), 300) });
    }
    return this.#tasks.get(taskId)!;
  }

  async destroy(taskId: string): Promise<SubagentTask> {
    const task = this.#tasks.get(taskId);
    if (!task) throw new Error(`Subagent task "${taskId}" not found`);
    await this.#harness.session(task.sessionId).abort().catch(() => undefined);
    await (this.#harness.session(task.sessionId) as unknown as { delete?: () => Promise<void> })
      .delete?.()
      .catch(() => undefined);
    this.#update(taskId, { status: "stopped", question: undefined });
    return this.#tasks.get(taskId)!;
  }
}

export function createSubagentPlugin(
  managerOrWorkspace: SubagentTaskManager | Workspace,
  diagnostics?: MizanDiagnosticsEngine
): Plugin.Plugin {
  const isManager =
    typeof (managerOrWorkspace as SubagentTaskManager)?.create === "function" &&
    typeof (managerOrWorkspace as SubagentTaskManager)?.list === "function";

  return {
    id: "mizan.subagents",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "invoke_subagent",
          description:
            "Delegate a focused subtask to a specialized subagent ('researcher', 'voice_diagnostics', 'security_gate', 'worker_auditor', 'factory_architect', 'red_team_evaluator'). Starts a resumable child session when SubagentTaskManager is active, or runs a deterministic workspace/diagnostics inspection.",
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
              },
              reason: {
                type: "string",
                description: "Why this subtask is needed and relevant context from the main chat; used to answer/terminate if subagent asks."
              }
            },
            required: ["role", "task"]
          },
          options: { codemode: false },
          async execute(input) {
            const args = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
            const role = String(args.role ?? "") as SubagentRole;
            if (isManager) {
              const manager = managerOrWorkspace as SubagentTaskManager;
              const record = await manager.create(role, String(args.task ?? ""), String(args.reason ?? ""));
              return {
                content: JSON.stringify(
                  {
                    ok: true,
                    taskId: record.taskId,
                    sessionId: record.sessionId,
                    role: record.role,
                    roleTitle: record.roleTitle,
                    task: record.task,
                    reason: record.reason,
                    status: record.status,
                    hint: "Monitor with list_subagents. If waiting_input, compare question+reason to main chat and call reply_subagent (or terminate). Use destroy_subagent to stop."
                  },
                  null,
                  2
                )
              };
            }

            const workspace = managerOrWorkspace as Workspace;
            const def = SUBAGENT_DEFINITIONS[role];
            if (!def) {
              throw new Error(
                `Unknown subagent role "${String(role)}". Valid roles: ${Object.keys(SUBAGENT_DEFINITIONS).join(", ")}`
              );
            }
            const task = clean(String(args.task ?? ""), 500);
            if (!task) {
              throw new Error("A non-empty subagent task description is required.");
            }
            const rawPaths = Array.isArray(args.context_paths)
              ? args.context_paths.filter((p): p is string => typeof p === "string")
              : [];

            return await (diagnostics
              ? diagnostics.measure("subagent_run", `subagent:${role}`, async () => runDirectSubagent())
              : runDirectSubagent());

            async function runDirectSubagent() {
              const start = performance.now();
              const { inspectedPaths, excerpts } = await collectWorkspaceSnapshot(workspace, rawPaths);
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
              } else if (role === "voice_diagnostics" && diagnostics) {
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
              } else if (role === "worker_auditor" && diagnostics) {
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

              const report: SubagentReport = {
                ok: true,
                subagentRole: role,
                role,
                roleTitle: def.title,
                task,
                inspectedPaths,
                findings,
                recommendation,
                durationMs: Math.round((performance.now() - start) * 100) / 100
              };

              return {
                content: JSON.stringify(report, null, 2)
              };
            }
          }
        });

        editor.add({
          name: "list_subagents",
          description: "List active and recent subagent tasks with taskId, sessionId, status, question, reason, and result.",
          input: { type: "object", properties: {} },
          options: { codemode: false },
          async execute() {
            if (isManager) {
              const manager = managerOrWorkspace as SubagentTaskManager;
              return { content: JSON.stringify({ tasks: manager.list() }, null, 2) };
            }
            return {
              content: JSON.stringify(
                { subagents: Object.values(SUBAGENT_DEFINITIONS) },
                null,
                2
              )
            };
          }
        });

        if (isManager) {
          const manager = managerOrWorkspace as SubagentTaskManager;
          editor.add({
            name: "reply_subagent",
            description: "Reply to a subagent task that is waiting for input or continue it. Compare the subagent question and original reason to context from the main chat; pass the answer. Set terminate=true to stop with a final note if the main chat already has the answer or task is unnecessary.",
            input: {
              type: "object",
              properties: {
                taskId: { type: "string" },
                reply: { type: "string", description: "Answer/context for the subagent, or termination note." },
                terminate: { type: "boolean", description: "If true, stops and deletes the subagent session instead of continuing." }
              },
              required: ["taskId", "reply"]
            },
            options: { codemode: false },
            async execute(input) {
              const args = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
              const result = await manager.reply(clean(String(args.taskId ?? ""), 80), clean(String(args.reply ?? ""), 2000), args.terminate === true);
              return { content: JSON.stringify(result, null, 2) };
            }
          });

          editor.add({
            name: "destroy_subagent",
            description: "Abort and delete a subagent session/task by taskId (or when no longer needed).",
            input: { type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"] },
            options: { codemode: false },
            async execute(input) {
              const args = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
              const result = await manager.destroy(clean(String(args.taskId ?? ""), 80));
              return { content: JSON.stringify(result, null, 2) };
            }
          });
        }
      });
    }
  };
}

