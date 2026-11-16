import type { Plugin } from "@opencode/plugin";
import {
  clean,
  type AdaptiveSessionState,
  type CodingLearning
} from "./adaptive-prompt";

export type SpanCategory =
  | "tool_exec"
  | "subagent_run"
  | "mcp_probe"
  | "voice_agent"
  | "ws_rpc";

export interface LatencySpan {
  readonly category: SpanCategory;
  readonly operation: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly error?: string;
  readonly timestamp: number;
}

export interface CategoryMetrics {
  readonly category: SpanCategory;
  readonly count: number;
  readonly errorCount: number;
  readonly errorRate: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly lastOperation: string | null;
  readonly bottleneckDetected: boolean;
  readonly bottleneckReason: string | null;
}

export type ConfigCheckStatus = "ok" | "warning" | "conflict";

export interface ConfigAuditItem {
  readonly id: string;
  readonly component: string;
  readonly status: ConfigCheckStatus;
  readonly summary: string;
  readonly remediation?: string;
}

export interface VoiceAgentHealthReport {
  readonly reachable: boolean;
  readonly connectionMode: "service_binding" | "remote_url" | "cloudflare_api_discovered" | "unconfigured";
  readonly workerName: string;
  readonly latencyMs: number | null;
  readonly statusText: string;
  readonly checkedAt: number;
  readonly discoveredScript?: {
    readonly id: string;
    readonly modifiedOn?: string;
  };
}

export interface VoiceCallDiagnosticInput {
  readonly callId?: string;
  readonly tenantId?: string;
  readonly intentId?: string | null;
  readonly intentResolved?: boolean;
  readonly handedOff?: boolean;
  readonly endReason?: string;
  readonly totalTurns?: number;
  readonly honorificHits?: number;
  readonly msaHits?: number;
  readonly llmErrors?: number;
  readonly slotFailures?: Record<string, number>;
  readonly transcriptExcerpt?: string;
}

export interface VoiceCallCorrelationReport {
  readonly callId: string;
  readonly severity: "healthy" | "degraded" | "critical";
  readonly rootCauses: readonly string[];
  readonly recommendations: readonly string[];
  readonly correlatedMetrics: {
    readonly honorificHits: number;
    readonly msaHits: number;
    readonly llmErrors: number;
    readonly totalTurns: number;
    readonly intentResolved: boolean;
  };
}

export interface DiagnosticsReport {
  readonly generatedAt: number;
  readonly overallStatus: "healthy" | "degraded" | "critical";
  readonly configAudit: readonly ConfigAuditItem[];
  readonly metrics: readonly CategoryMetrics[];
  readonly bottlenecks: readonly string[];
  readonly recentFailures: readonly LatencySpan[];
  readonly voiceAgent: VoiceAgentHealthReport;
  readonly adaptiveSummary: {
    readonly currentPhase: string;
    readonly stepsInPhase: number;
    readonly pendingConfirmations: number;
    readonly learnedAdaptationsCount: number;
  };
}

export interface DiagnosticsEnv {
  readonly AI?: unknown;
  readonly LOADER?: unknown;
  readonly MIZAN_DEV_SANDBOX?: unknown;
  readonly MIZAN_VOICE_AGENT?: Fetcher;
  readonly MIZAN_VOICE_AGENT_URL?: string;
  readonly STUDIO_API_TOKEN?: string;
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_ALLOWED_REPOS?: string;
  readonly CLOUDFLARE_API_TOKEN?: string;
  readonly CLOUDFLARE_ACCOUNT_ID?: string;
  readonly CODING_AGENT_AUTH_TOKEN?: string;
}

const MAX_SPANS_PER_CATEGORY = 200;
const BOTTLENECK_P95_MS = 2500;
const BOTTLENECK_ERROR_RATE = 0.2;

const ALL_CATEGORIES: readonly SpanCategory[] = [
  "tool_exec",
  "subagent_run",
  "mcp_probe",
  "voice_agent",
  "ws_rpc"
];

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx]! * 100) / 100;
}

/**
 * Audits Worker bindings and environment variables for configuration conflicts
 * and missing dependencies without exposing any secret values.
 */
export function auditConfigConflicts(env: DiagnosticsEnv): ConfigAuditItem[] {
  const items: ConfigAuditItem[] = [];

  const hasAi = Boolean(env.AI);
  const hasLoader = Boolean(env.LOADER);
  items.push({
    id: "core_bindings",
    component: "Workers AI & Loader",
    status: hasAi && hasLoader ? "ok" : "conflict",
    summary:
      hasAi && hasLoader
        ? "AI and LOADER bindings are active."
        : `Missing core runtime binding (${!hasAi ? "AI " : ""}${!hasLoader ? "LOADER" : ""}).`,
    ...(hasAi && hasLoader
      ? {}
      : { remediation: "Verify `ai` and `worker_loaders` bindings in wrangler.jsonc." })
  });

  const hasCfToken = Boolean(env.CLOUDFLARE_API_TOKEN?.trim());
  const hasCfAccount = Boolean(env.CLOUDFLARE_ACCOUNT_ID?.trim());
  if (hasCfToken !== hasCfAccount) {
    items.push({
      id: "cloudflare_api_pair",
      component: "Cloudflare Worker Inspection",
      status: "conflict",
      summary: hasCfToken
        ? "CLOUDFLARE_API_TOKEN is set without CLOUDFLARE_ACCOUNT_ID."
        : "CLOUDFLARE_ACCOUNT_ID is set without CLOUDFLARE_API_TOKEN.",
      remediation:
        "Set both CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID via `wrangler secret put` so account-wide Worker inspection and Voice Worker auto-discovery can authenticate."
    });
  } else {
    items.push({
      id: "cloudflare_api_pair",
      component: "Cloudflare Worker Inspection",
      status: hasCfToken ? "ok" : "warning",
      summary: hasCfToken
        ? "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are both configured."
        : "Cloudflare account inspection secrets are not configured (read-only Worker API tools disabled).",
      ...(hasCfToken
        ? {}
        : { remediation: "Configure CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for live Worker audits." })
    });
  }

  const hasGhToken = Boolean(env.GITHUB_TOKEN?.trim());
  const hasGhAllowedRepos = Boolean(env.GITHUB_ALLOWED_REPOS?.trim());
  if (hasGhAllowedRepos && !hasGhToken) {
    items.push({
      id: "github_integration",
      component: "GitHub Repository Tools",
      status: "conflict",
      summary: "GITHUB_ALLOWED_REPOS is configured, but GITHUB_TOKEN is missing.",
      remediation: "Set GITHUB_TOKEN via `wrangler secret put GITHUB_TOKEN`."
    });
  } else {
    items.push({
      id: "github_integration",
      component: "GitHub Repository Tools",
      status: hasGhToken ? "ok" : "warning",
      summary: hasGhToken
        ? `GITHUB_TOKEN is configured (${hasGhAllowedRepos ? "repo allowlist active" : "all accessible repos"}).`
        : "GITHUB_TOKEN is not set (GitHub read/write tools will reject calls).",
      ...(hasGhToken ? {} : { remediation: "Run `wrangler secret put GITHUB_TOKEN` to enable GitHub tools." })
    });
  }

  const hasSandboxBinding = Boolean(env.MIZAN_DEV_SANDBOX);
  const hasAuthToken = Boolean(env.CODING_AGENT_AUTH_TOKEN?.trim());
  items.push({
    id: "linux_sandbox_gate",
    component: "Mizan Linux Sandbox",
    status: hasSandboxBinding ? "ok" : "warning",
    summary: hasSandboxBinding
      ? `MIZAN_DEV_SANDBOX is active (` +
        `linux_exec, linux_sync_workspace, linux_sandbox_status registered; ` +
        `${hasAuthToken ? "token gate active" : "Safe Frame confirmed:true gate active"}).`
      : "Linux Sandbox container binding (MIZAN_DEV_SANDBOX) is not configured."
  });

  const hasVoiceBinding = Boolean(env.MIZAN_VOICE_AGENT);
  const hasVoiceUrl = Boolean(env.MIZAN_VOICE_AGENT_URL?.trim());
  items.push({
    id: "mizan_voice_binding",
    component: "Mizan Voice Agent (mizan-consult)",
    status: hasVoiceBinding || hasVoiceUrl || (hasCfToken && hasCfAccount) ? "ok" : "warning",
    summary: hasVoiceBinding
      ? "Direct Service Binding MIZAN_VOICE_AGENT is active."
      : hasVoiceUrl
        ? "MIZAN_VOICE_AGENT_URL fallback endpoint is configured."
        : hasCfToken && hasCfAccount
          ? "Service binding not attached; using Cloudflare API auto-discovery for mizan-consult."
          : "MIZAN_VOICE_AGENT service binding not attached (operating in local call-correlation mode).",
    ...(hasVoiceBinding
      ? {}
      : {
          remediation:
            'Add `"services": [{ "binding": "MIZAN_VOICE_AGENT", "service": "mizan-consult" }]` in wrangler.jsonc when deploying alongside mizan-consult.'
        })
  });

  return items;
}

/**
 * Correlates Mizan Voice Agent (`mizan-consult`) call metrics and transcript
 * signals to identify root causes across `guard.ts`, `manager.ts`, and `evaluator.ts`.
 */
export function correlateVoiceCallDiagnostics(
  input: VoiceCallDiagnosticInput
): VoiceCallCorrelationReport {
  const callId = clean(input.callId, 64) || "unspecified-call";
  const honorificHits = Number(input.honorificHits ?? 0);
  const msaHits = Number(input.msaHits ?? 0);
  const llmErrors = Number(input.llmErrors ?? 0);
  const totalTurns = Number(input.totalTurns ?? 0);
  const intentResolved = Boolean(input.intentResolved);
  const handedOff = Boolean(input.handedOff);
  const endReason = clean(input.endReason, 80) || "unknown";

  const rootCauses: string[] = [];
  const recommendations: string[] = [];

  if (llmErrors > 0) {
    rootCauses.push(
      `Anthropic LLM streaming or forced-tool call failed ${llmErrors} time(s) during call "${callId}".`
    );
    recommendations.push(
      "Check ANTHROPIC_API_KEY quota/rate-limits on mizan-consult and verify prompt cache block sizes in src/prompt.ts."
    );
  }

  if (honorificHits > 0 || msaHits > 0) {
    rootCauses.push(
      `Output guard (src/guard.ts) intercepted ${honorificHits} banned honorific(s) and ${msaHits} Modern Standard Arabic marker(s).`
    );
    recommendations.push(
      "Inspect <learned_adaptations> in mizan-db D1 table `learnings` to ensure no low-quality learning is nudging formal register; verify validateLearning() regexes in src/evaluator.ts."
    );
  }

  const failedSlots = Object.entries(input.slotFailures ?? {}).filter(([, count]) => count >= 2);
  if (failedSlots.length > 0) {
    const summary = failedSlots.map(([slot, count]) => `${slot} (${count}x)`).join(", ");
    rootCauses.push(`Repeated slot validation failures in DATA_COLLECTION: ${summary}.`);
    recommendations.push(
      "Verify VALIDATORS in mizan/src/manager.ts (e.g., phone_eg normalization or relative date_iso resolution) and ensure the agent switches to WhatsApp link / callback after 2 failures."
    );
  }

  if (!intentResolved && handedOff) {
    rootCauses.push(`Call ended via human handoff (reason: "${endReason}") before intent resolution.`);
    recommendations.push(
      "Check transcript around the handoff turn for missing <business_knowledge> facts or action webhook 4xx/5xx responses."
    );
  } else if (!intentResolved && totalTurns > 10) {
    rootCauses.push(`Call stalled for ${totalTurns} turns without resolving intent "${clean(input.intentId, 40) || "none"}".`);
    recommendations.push(
      "Check SOFT_LIMIT escalation in mizan/src/manager.ts and verify autoAdvance() exit conditions for awaitingConfirm slots."
    );
  }

  if (input.transcriptExcerpt) {
    const excerpt = clean(input.transcriptExcerpt, 600);
    if (/حضرتك|يا فندم|سيادتك/u.test(excerpt)) {
      rootCauses.push("Transcript excerpt contains forbidden honorific address forms.");
      recommendations.push("Confirm sanitizeChunk() in mizan/src/guard.ts is applied before WebSocket speech emission.");
    }
  }

  if (rootCauses.length === 0) {
    rootCauses.push("No guard, LLM, or state-machine anomalies detected in the supplied call telemetry.");
    recommendations.push("Continue monitoring A/B holdout vs treated intent_resolved rates in the D1 `calls` table.");
  }

  const severity: VoiceCallCorrelationReport["severity"] =
    llmErrors > 0 || (!intentResolved && (failedSlots.length > 0 || totalTurns > 12))
      ? "critical"
      : honorificHits > 0 || msaHits > 0 || !intentResolved
        ? "degraded"
        : "healthy";

  return {
    callId,
    severity,
    rootCauses,
    recommendations,
    correlatedMetrics: {
      honorificHits,
      msaHits,
      llmErrors,
      totalTurns,
      intentResolved
    }
  };
}

/**
 * Event-driven, zero-timer diagnostics & bottleneck detection engine for
 * `OpenCodeAgent`. Preserves Durable Object 30-second hibernation.
 */
export class MizanDiagnosticsEngine {
  readonly #spans = new Map<SpanCategory, LatencySpan[]>();
  readonly #env: DiagnosticsEnv;
  #lastVoiceReport: VoiceAgentHealthReport | null = null;

  constructor(env: DiagnosticsEnv) {
    this.#env = env;
    for (const category of ALL_CATEGORIES) {
      this.#spans.set(category, []);
    }
  }

  recordSpan(span: Omit<LatencySpan, "timestamp"> & { timestamp?: number }): LatencySpan {
    const entry: LatencySpan = {
      category: span.category,
      operation: clean(span.operation, 80) || "unknown",
      durationMs: Math.max(0, Math.round(span.durationMs * 100) / 100),
      ok: span.ok,
      ...(span.error ? { error: clean(span.error, 200) } : {}),
      timestamp: span.timestamp ?? Date.now()
    };
    const list = this.#spans.get(entry.category) ?? [];
    list.push(entry);
    if (list.length > MAX_SPANS_PER_CATEGORY) {
      list.splice(0, list.length - MAX_SPANS_PER_CATEGORY);
    }
    this.#spans.set(entry.category, list);
    return entry;
  }

  async measure<T>(
    category: SpanCategory,
    operation: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const start = performance.now();
    try {
      const result = await fn();
      this.recordSpan({
        category,
        operation,
        durationMs: performance.now() - start,
        ok: true
      });
      return result;
    } catch (error) {
      this.recordSpan({
        category,
        operation,
        durationMs: performance.now() - start,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  getCategoryMetrics(): CategoryMetrics[] {
    return ALL_CATEGORIES.map((category) => {
      const list = this.#spans.get(category) ?? [];
      const count = list.length;
      if (count === 0) {
        return {
          category,
          count: 0,
          errorCount: 0,
          errorRate: 0,
          p50Ms: 0,
          p95Ms: 0,
          p99Ms: 0,
          maxMs: 0,
          lastOperation: null,
          bottleneckDetected: false,
          bottleneckReason: null
        };
      }
      const durations = list.map((s) => s.durationMs).sort((a, b) => a - b);
      const errorCount = list.filter((s) => !s.ok).length;
      const errorRate = Math.round((errorCount / count) * 1000) / 1000;
      const p50Ms = percentile(durations, 50);
      const p95Ms = percentile(durations, 95);
      const p99Ms = percentile(durations, 99);
      const maxMs = durations[durations.length - 1] ?? 0;
      const lastOperation = list[list.length - 1]?.operation ?? null;

      const reasons: string[] = [];
      if (p95Ms > BOTTLENECK_P95_MS) {
        reasons.push(`high p95 latency (${p95Ms}ms > ${BOTTLENECK_P95_MS}ms)`);
      }
      if (count >= 3 && errorRate >= BOTTLENECK_ERROR_RATE) {
        reasons.push(`elevated error rate (${Math.round(errorRate * 100)}%)`);
      }

      return {
        category,
        count,
        errorCount,
        errorRate,
        p50Ms,
        p95Ms,
        p99Ms,
        maxMs,
        lastOperation,
        bottleneckDetected: reasons.length > 0,
        bottleneckReason: reasons.length > 0 ? reasons.join("; ") : null
      };
    });
  }

  /**
   * Probes the internal Mizan Voice Agent (`mizan-consult`) worker via:
   * 1. Direct Cloudflare Service Binding (`env.MIZAN_VOICE_AGENT.fetch("https://mizan-consult/health")`)
   * 2. Fallback URL (`env.MIZAN_VOICE_AGENT_URL`)
   * 3. Cloudflare Workers API auto-discovery (`mizan-consult` / `mizan-voice` script metadata)
   */
  async probeVoiceAgent(forceRefresh = false): Promise<VoiceAgentHealthReport> {
    if (!forceRefresh && this.#lastVoiceReport && Date.now() - this.#lastVoiceReport.checkedAt < 15_000) {
      return this.#lastVoiceReport;
    }

    const start = performance.now();

    // 1. Direct Service Binding
    if (this.#env.MIZAN_VOICE_AGENT) {
      try {
        const response = await this.#env.MIZAN_VOICE_AGENT.fetch(
          new Request("https://mizan-consult.internal/health", { method: "GET" })
        );
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const ok = response.ok;
        this.recordSpan({
          category: "voice_agent",
          operation: "service_binding:/health",
          durationMs: latencyMs,
          ok,
          ...(ok ? {} : { error: `HTTP ${response.status}` })
        });
        this.#lastVoiceReport = {
          reachable: ok,
          connectionMode: "service_binding",
          workerName: "mizan-consult",
          latencyMs,
          statusText: ok
            ? `Connected via MIZAN_VOICE_AGENT Service Binding (${latencyMs}ms)`
            : `Service Binding responded with HTTP ${response.status}`,
          checkedAt: Date.now()
        };
        return this.#lastVoiceReport;
      } catch (error) {
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const msg = error instanceof Error ? error.message : String(error);
        this.recordSpan({
          category: "voice_agent",
          operation: "service_binding:/health",
          durationMs: latencyMs,
          ok: false,
          error: msg
        });
        this.#lastVoiceReport = {
          reachable: false,
          connectionMode: "service_binding",
          workerName: "mizan-consult",
          latencyMs,
          statusText: `Service Binding error: ${clean(msg, 140)}`,
          checkedAt: Date.now()
        };
        return this.#lastVoiceReport;
      }
    }

    // 2. Fallback URL if configured
    const voiceUrl = this.#env.MIZAN_VOICE_AGENT_URL?.trim();
    if (voiceUrl) {
      try {
        const target = new URL("/health", voiceUrl).toString();
        const response = await fetch(target, {
          method: "GET",
          signal: AbortSignal.timeout(5000)
        });
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const ok = response.ok;
        this.recordSpan({
          category: "voice_agent",
          operation: "remote_url:/health",
          durationMs: latencyMs,
          ok,
          ...(ok ? {} : { error: `HTTP ${response.status}` })
        });
        this.#lastVoiceReport = {
          reachable: ok,
          connectionMode: "remote_url",
          workerName: "mizan-consult",
          latencyMs,
          statusText: ok
            ? `Reachable via MIZAN_VOICE_AGENT_URL (${latencyMs}ms)`
            : `MIZAN_VOICE_AGENT_URL returned HTTP ${response.status}`,
          checkedAt: Date.now()
        };
        return this.#lastVoiceReport;
      } catch (error) {
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const msg = error instanceof Error ? error.message : String(error);
        this.recordSpan({
          category: "voice_agent",
          operation: "remote_url:/health",
          durationMs: latencyMs,
          ok: false,
          error: msg
        });
      }
    }

    // 3. Auto-discover internal Voice Worker via Cloudflare API if credentials exist
    const cfToken = this.#env.CLOUDFLARE_API_TOKEN?.trim();
    const cfAccount = this.#env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (cfToken && cfAccount) {
      try {
        const res = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccount)}/workers/scripts`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${cfToken}`,
              "Content-Type": "application/json"
            },
            signal: AbortSignal.timeout(5000)
          }
        );
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        if (res.ok) {
          const payload = (await res.json()) as {
            result?: Array<{ id?: string; modified_on?: string }>;
          };
          const scripts = Array.isArray(payload.result) ? payload.result : [];
          const voiceScript = scripts.find(
            (s) =>
              typeof s.id === "string" &&
              /mizan[-_]*(?:consult|voice|call)/i.test(s.id)
          );
          this.recordSpan({
            category: "voice_agent",
            operation: "cf_api:discover_voice_worker",
            durationMs: latencyMs,
            ok: true
          });
          if (voiceScript && voiceScript.id) {
            this.#lastVoiceReport = {
              reachable: true,
              connectionMode: "cloudflare_api_discovered",
              workerName: voiceScript.id,
              latencyMs,
              statusText: `Auto-discovered internal Worker "${voiceScript.id}" in Cloudflare account (${latencyMs}ms). Attach MIZAN_VOICE_AGENT Service Binding for direct RPC.`,
              checkedAt: Date.now(),
              discoveredScript: {
                id: voiceScript.id,
                ...(voiceScript.modified_on ? { modifiedOn: voiceScript.modified_on } : {})
              }
            };
            return this.#lastVoiceReport;
          }
        }
      } catch {
        // Ignore discovery network errors in restricted environments
      }
    }

    this.#lastVoiceReport = {
      reachable: false,
      connectionMode: "unconfigured",
      workerName: "mizan-consult",
      latencyMs: null,
      statusText:
        "Internal Voice Worker (mizan-consult) has no public URL and MIZAN_VOICE_AGENT Service Binding is not attached yet. Offline call-log correlation is ready.",
      checkedAt: Date.now()
    };
    return this.#lastVoiceReport;
  }

  async generateReport(options: {
    adaptiveState?: AdaptiveSessionState;
    learnings?: readonly CodingLearning[];
    probeVoice?: boolean;
  } = {}): Promise<DiagnosticsReport> {
    const configAudit = auditConfigConflicts(this.#env);
    const metrics = this.getCategoryMetrics();
    const voiceAgent =
      options.probeVoice || !this.#lastVoiceReport
        ? await this.probeVoiceAgent(Boolean(options.probeVoice))
        : this.#lastVoiceReport;

    const bottlenecks = metrics
      .filter((m) => m.bottleneckDetected && m.bottleneckReason)
      .map((m) => `${m.category}: ${m.bottleneckReason}`);

    const allSpans: LatencySpan[] = [];
    for (const list of this.#spans.values()) {
      for (const span of list) {
        if (!span.ok) allSpans.push(span);
      }
    }
    allSpans.sort((a, b) => b.timestamp - a.timestamp);
    const recentFailures = allSpans.slice(0, 10);

    const hasConflict = configAudit.some((item) => item.status === "conflict");
    const overallStatus: DiagnosticsReport["overallStatus"] =
      hasConflict && bottlenecks.length > 0
        ? "critical"
        : hasConflict || bottlenecks.length > 0 || recentFailures.length > 0
          ? "degraded"
          : "healthy";

    return {
      generatedAt: Date.now(),
      overallStatus,
      configAudit,
      metrics,
      bottlenecks,
      recentFailures,
      voiceAgent,
      adaptiveSummary: {
        currentPhase: options.adaptiveState?.phase ?? "DISCOVERY_INSPECT",
        stepsInPhase: options.adaptiveState?.turnsInPhase ?? 0,
        pendingConfirmations: options.adaptiveState?.pendingConfirmations.length ?? 0,
        learnedAdaptationsCount: options.learnings?.length ?? 0
      }
    };
  }

  async #callStudioOps(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const start = performance.now();
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const token = this.#env.STUDIO_API_TOKEN?.trim();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    // Prefer Service Binding over URL when both are configured
    if (this.#env.MIZAN_VOICE_AGENT && typeof this.#env.MIZAN_VOICE_AGENT.fetch === "function") {
      try {
        const res = await this.#env.MIZAN_VOICE_AGENT.fetch(
          new Request(`https://mizan-voice-studio-dev.internal${path}`, { ...init, headers })
        );
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as Record<
          string,
          unknown
        >;
        this.recordSpan({
          category: "voice_agent",
          operation: `studio_binding:${path}`,
          durationMs: latencyMs,
          ok: res.ok && data.ok !== false,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` })
        });
        return { ...data, connectionMode: "service_binding", status: res.status };
      } catch (err) {
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const msg = err instanceof Error ? err.message : String(err);
        this.recordSpan({
          category: "voice_agent",
          operation: `studio_binding:${path}`,
          durationMs: latencyMs,
          ok: false,
          error: msg
        });
        return { ok: false, connectionMode: "service_binding", error: clean(msg, 180) };
      }
    }

    const baseUrl = this.#env.MIZAN_VOICE_AGENT_URL?.trim();
    if (baseUrl) {
      try {
        const target = new URL(path, baseUrl).toString();
        const res = await fetch(target, {
          ...init,
          headers,
          signal: AbortSignal.timeout(8000)
        });
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as Record<
          string,
          unknown
        >;
        this.recordSpan({
          category: "voice_agent",
          operation: `studio_url:${path}`,
          durationMs: latencyMs,
          ok: res.ok && data.ok !== false,
          ...(res.ok ? {} : { error: `HTTP ${res.status}` })
        });
        return { ...data, connectionMode: "remote_url", status: res.status };
      } catch (err) {
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        const msg = err instanceof Error ? err.message : String(err);
        this.recordSpan({
          category: "voice_agent",
          operation: `studio_url:${path}`,
          durationMs: latencyMs,
          ok: false,
          error: msg
        });
        return { ok: false, connectionMode: "remote_url", error: clean(msg, 180) };
      }
    }

    return {
      ok: false,
      connectionMode: "unconfigured",
      error:
        "Neither MIZAN_VOICE_AGENT Service Binding nor MIZAN_VOICE_AGENT_URL is configured for mizan-voice-studio-dev."
    };
  }

  async fetchStudioStatus(): Promise<Record<string, unknown>> {
    return this.#callStudioOps("/api/ops/status", { method: "GET" });
  }

  async simulateStudioTurn(tenantId: string, message: string): Promise<Record<string, unknown>> {
    return this.#callStudioOps("/api/ops/agents/simulate-turn", {
      method: "POST",
      body: JSON.stringify({
        tenantId: clean(tenantId, 64),
        message: clean(message, 1000)
      })
    });
  }

  async runStudioGates(): Promise<Record<string, unknown>> {
    return this.#callStudioOps("/api/ops/gates/run", {
      method: "POST",
      body: JSON.stringify({})
    });
  }
}

export function createDiagnosticsPlugin(
  engine: MizanDiagnosticsEngine,
  options: {
    getAdaptiveState?: () => AdaptiveSessionState;
    getLearnings?: () => Promise<readonly CodingLearning[]>;
  } = {}
): Plugin.Plugin {
  return {
    id: "mizan.diagnostics",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "mizan_run_diagnostics",
          description:
            "Run automated system diagnostics across the OpenCodeAgent Durable Object: checks configuration/dependency conflicts, p50/p95/p99 latency bottlenecks, recent failures, and Mizan Voice Agent connectivity.",
          input: {
            type: "object",
            properties: {
              probe_voice: {
                type: "boolean",
                description: "If true, actively probe the Mizan Voice Agent (mizan-consult) service binding or Cloudflare account."
              }
            }
          },
          options: { codemode: false },
          async execute(input) {
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            const learnings = options.getLearnings ? await options.getLearnings() : [];
            const report = await engine.generateReport({
              adaptiveState: options.getAdaptiveState?.(),
              learnings,
              probeVoice: Boolean(args.probe_voice ?? true)
            });
            return {
              content: JSON.stringify(report, null, 2)
            };
          }
        });

        editor.add({
          name: "mizan_voice_diagnostics",
          description:
            "Collaboratively diagnose the internal Mizan Voice Agent (mizan-consult): probes Worker health via Service Binding / auto-discovery and correlates call telemetry (honorific_hits, msa_hits, llm_errors, slotFailures, transcript excerpt) to identify root causes in guard.ts, manager.ts, or evaluator.ts.",
          input: {
            type: "object",
            properties: {
              call_id: { type: "string", description: "Call UUID (e.g., 'call_abc123')." },
              intent_id: { type: "string", description: "Intent ID (e.g., 'book_appointment')." },
              intent_resolved: { type: "boolean" },
              handed_off: { type: "boolean" },
              end_reason: { type: "string" },
              total_turns: { type: "number" },
              honorific_hits: { type: "number", description: "Count of banned honorifics caught by guard.ts." },
              msa_hits: { type: "number", description: "Count of MSA markers caught by guard.ts." },
              llm_errors: { type: "number", description: "Count of Anthropic API / forced-tool errors." },
              transcript_excerpt: { type: "string", description: "Optional transcript snippet to analyze." }
            }
          },
          options: { codemode: false },
          async execute(input) {
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            const health = await engine.probeVoiceAgent(true);
            const correlation = correlateVoiceCallDiagnostics({
              callId: typeof args.call_id === "string" ? args.call_id : undefined,
              intentId: typeof args.intent_id === "string" ? args.intent_id : undefined,
              intentResolved: typeof args.intent_resolved === "boolean" ? args.intent_resolved : true,
              handedOff: Boolean(args.handed_off),
              endReason: typeof args.end_reason === "string" ? args.end_reason : undefined,
              totalTurns: typeof args.total_turns === "number" ? args.total_turns : 0,
              honorificHits: typeof args.honorific_hits === "number" ? args.honorific_hits : 0,
              msaHits: typeof args.msa_hits === "number" ? args.msa_hits : 0,
              llmErrors: typeof args.llm_errors === "number" ? args.llm_errors : 0,
              transcriptExcerpt:
                typeof args.transcript_excerpt === "string" ? args.transcript_excerpt : undefined
            });
            return {
              content: JSON.stringify(
                {
                  voiceWorkerHealth: health,
                  callCorrelation: correlation
                },
                null,
                2
              )
            };
          }
        });

        editor.add({
          name: "studio_status",
          description:
            "Read-only status check of `mizan-voice-studio-dev` (`/api/ops/status`): lists active dev agents, immutable version pointers, locked prompt layers, recent turn traces, and quality gate results. Publish, activate, and export remain human-only.",
          input: {
            type: "object",
            properties: {}
          },
          options: { codemode: false },
          async execute() {
            const status = await engine.fetchStudioStatus();
            return {
              content: JSON.stringify(status, null, 2)
            };
          }
        });

        editor.add({
          name: "studio_simulate_turn",
          description:
            "Run a simulated voice turn on `mizan-voice-studio-dev` (`/api/ops/agents/simulate-turn`) using the shared turn engine. Returns PII-scrubbed input, Arabic output guard violations, active config version, and LLM latency.",
          input: {
            type: "object",
            properties: {
              tenant_id: {
                type: "string",
                description: "Target tenant slug in `mizan-voice-studio-dev` (e.g., 'alex-pilot-01')."
              },
              message: {
                type: "string",
                description: "Caller utterance in Egyptian Arabic or English to simulate."
              }
            },
            required: ["tenant_id", "message"]
          },
          options: { codemode: false },
          async execute(input) {
            const args =
              typeof input === "object" && input !== null
                ? (input as Record<string, unknown>)
                : {};
            const tenantId = typeof args.tenant_id === "string" ? args.tenant_id : "alex-pilot-01";
            const message = typeof args.message === "string" ? args.message : "";
            const result = await engine.simulateStudioTurn(tenantId, message);
            return {
              content: JSON.stringify(result, null, 2)
            };
          }
        });

        editor.add({
          name: "studio_run_gates",
          description:
            "Execute deterministic CI/CD quality gates on `mizan-voice-studio-dev` (`/api/ops/gates/run`): checks Egyptian PII scrubber, Arabic output guard, tenant D1 isolation, and runtime secret readiness.",
          input: {
            type: "object",
            properties: {}
          },
          options: { codemode: false },
          async execute() {
            const gates = await engine.runStudioGates();
            return {
              content: JSON.stringify(gates, null, 2)
            };
          }
        });
      });
    }
  };
}
