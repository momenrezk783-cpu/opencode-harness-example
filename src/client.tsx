import {
  Badge,
  InputArea,
  PoweredByCloudflare
} from "@cloudflare/kumo";
import {
  ArrowUp as ArrowUpIcon,
  BrainIcon,
  CheckCircleIcon,
  CodeIcon,
  File as FileIcon,
  FilePlusIcon,
  FileText as FileTextIcon,
  Folder as FolderIcon,
  FolderOpen as FolderOpenIcon,
  Paperclip as PaperclipIcon,
  CaretLeft as CaretLeftIcon,
  ArrowClockwise as RefreshIcon,
  X as XIcon,
  GearIcon,
  GitBranchIcon,
  Lightning as LightningIcon,
  ListBullets as ListIcon,
  Moon as MoonIcon,
  Plugs as PlugsIcon,
  Plus as PlusIcon,
  Scales as ScalesIcon,
  ShieldCheck as ShieldCheckIcon,
  SlidersHorizontal as SlidersIcon,
  Sparkle as SparkleIcon,
  Stop as StopIcon,
  Sun as SunIcon,
  TerminalWindow as TerminalIcon,
  XCircle as XCircleIcon
} from "@phosphor-icons/react";
import { code } from "@streamdown/code";
import { ROOT_SESSION, type OpenCodeMessage } from "agents/harness/opencode";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Streamdown } from "streamdown";
import {
  partTexts,
  useOpenCodeSession,
  type LiveText
} from "./use-opencode-session";
import type { ModelSelectionPolicy } from "./model-router";
type SubagentReport = {
  readonly ok: boolean;
  readonly subagentRole?: string;
  readonly roleTitle?: string;
  readonly role?: string;
  readonly task: string;
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly status?: string;
  readonly question?: string;
  readonly reason?: string;
  readonly durationMs?: number;
  readonly inspectedPaths?: readonly string[];
  readonly findings?: readonly string[];
  readonly recommendation?: string;
  readonly result?: string;
  readonly error?: string;
};
import type { QuestionForm } from "./questions";
import "./styles.css";

const OBJECT_KEY = "opencode-harness-object";
const SESSION_KEY = "opencode-harness-session";
const MODEL = "@cf/zai-org/glm-4.7-flash";

const CAPABILITY_PILLS = [
  {
    icon: <GearIcon size={14} weight="duotone" />,
    label: "Analyze Workers",
    value:
      "Use cloudflare_list_workers and cloudflare_analyze_worker to check all Cloudflare Workers in the account and suggest improvements without making any edits."
  },
  {
    icon: <BrainIcon size={14} weight="duotone" />,
    label: "Delegate Subagent",
    value:
      "Use invoke_subagent with role 'worker_auditor' to audit our Worker configuration, bindings, and latency bottlenecks."
  },
  {
    icon: <PlugsIcon size={14} weight="duotone" />,
    label: "Diagnose Voice Agent",
    value:
      "Use mizan_voice_diagnostics to check the internal Mizan Voice Agent (mizan-consult) health and correlate call guard/evaluator metrics."
  },
  {
    icon: <GitBranchIcon size={14} weight="duotone" />,
    label: "GitHub Repo & PRs",
    value:
      "Inspect the repository structure and recent commits using github_list_files and github_get_diff, then summarize the current branch status."
  },
  {
    icon: <TerminalIcon size={14} weight="duotone" />,
    label: "Linux Sandbox",
    value:
      "Propose running a diagnostic check inside MizanDevSandbox and ask for my confirmation first."
  },
  {
    icon: <ShieldCheckIcon size={14} weight="duotone" />,
    label: "Safe Frame Audit",
    value:
      "Use invoke_subagent with role 'security_gate' to audit workspace files and Worker bindings in Safe Frame Read-Only mode."
  }
] satisfies Array<{ icon: ReactNode; label: string; value: string }>;

type Assistant = Extract<OpenCodeMessage, { type: "assistant" }>;
type AssistantPart = Assistant["content"][number];
type ToolPart = Extract<AssistantPart, { type: "tool" }>;

/** This browser's Durable Object: one per browser, kept across reloads. */
function getObject(): string {
  const existing = localStorage.getItem(OBJECT_KEY);
  if (existing) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem(OBJECT_KEY, created);
  return created;
}

function MizanBrandMark({ size = 22 }: { size?: number }) {
  return (
    <span
      className="inline-flex items-center justify-center rounded-lg border border-[#C8A36A]/35 bg-[#082840] p-1.5 text-[#C8A36A] shadow-sm"
      aria-hidden="true"
    >
      <ScalesIcon size={size} weight="duotone" />
    </span>
  );
}

function ModeToggle() {
  const [mode, setMode] = useState(
    () => localStorage.getItem("theme") ?? "dark"
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    localStorage.setItem("theme", mode);
  }, [mode]);

  return (
    <button
      type="button"
      aria-label="Toggle theme"
      onClick={() => setMode((value) => (value === "light" ? "dark" : "light"))}
      className="inline-flex size-8 items-center justify-center rounded-lg border border-[#C8A36A]/20 bg-[#082840]/60 text-[#C4BAA6] transition hover:border-[#C8A36A]/50 hover:text-[#F7F4EC]"
    >
      {mode === "light" ? <MoonIcon size={15} /> : <SunIcon size={15} />}
    </button>
  );
}

function Block({ value }: { value: unknown }) {
  return (
    <pre className="max-h-52 overflow-auto rounded-lg border border-[#C8A36A]/20 bg-[#07111A]/90 p-3 font-mono text-xs leading-5 text-[#F7F4EC] whitespace-pre-wrap break-words">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}

function toolOutput(part: ToolPart): string {
  const state = part.state;
  if (state.status === "completed" || state.status === "error") {
    return (state.content ?? [])
      .map((content) => (content.type === "text" ? content.text : ""))
      .join("\n");
  }
  return "";
}

function parseSubagentReport(output: string): SubagentReport | null {
  if (!output) return null;
  try {
    const parsed = JSON.parse(output) as SubagentReport & { tasks?: unknown };
    if (parsed && typeof parsed === "object" && (parsed.taskId || parsed.sessionId || parsed.role || parsed.subagentRole || parsed.tasks)) {
      return parsed as SubagentReport;
    }
  } catch {
    // Fallback to raw output view
  }
  return null;
}

const TERMINAL_TOOL_NAMES = new Set([
  "run_shell_command",
  "linux_exec",
  "exec"
]);

function ToolCard({
  part,
  onQuickReply
}: {
  part: ToolPart;
  onQuickReply?: (text: string) => void;
}) {
  const { status } = part.state;
  const output = toolOutput(part);
  const failed = status === "error";
  const done = status === "completed";
  const needsApproval = output.includes("CONFIRMATION_REQUIRED");
  const isSubagent = part.name === "invoke_subagent" || part.name === "reply_subagent" || part.name === "destroy_subagent" || part.name === "list_subagents";
  const isTerminalTool = TERMINAL_TOOL_NAMES.has(part.name);
  const subagentReport = isSubagent ? parseSubagentReport(output) : null;

  const inputRecord =
    typeof part.state.input === "object" && part.state.input !== null
      ? (part.state.input as Record<string, unknown>)
      : {};
  const commandPreview =
    typeof inputRecord.command === "string"
      ? inputRecord.command
      : typeof inputRecord.path === "string"
        ? inputRecord.path
        : typeof inputRecord.task === "string"
          ? inputRecord.task
          : "";

  return (
    <details
      open={needsApproval || Boolean(subagentReport)}
      className={`rounded-xl border backdrop-blur-sm ${
        needsApproval
          ? "border-[#C8A36A] bg-[#082840]/75 shadow-md"
          : isSubagent
            ? "border-[#C8A36A]/45 bg-[#082840]/60"
            : isTerminalTool
              ? "border-[#C8A36A]/30 bg-[#07111A]/95"
              : "border-[#C8A36A]/25 bg-[#082840]/45"
      }`}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3.5 py-2.5">
        {failed ? (
          <XCircleIcon size={15} className="text-red-400" />
        ) : needsApproval ? (
          <ShieldCheckIcon size={16} className="text-[#C8A36A]" />
        ) : isSubagent ? (
          <BrainIcon size={16} className="text-[#C8A36A]" />
        ) : isTerminalTool ? (
          <TerminalIcon size={15} className="text-[#C8A36A]" />
        ) : done ? (
          <CheckCircleIcon size={15} className="text-[#C8A36A]" />
        ) : (
          <GearIcon size={15} className="animate-spin text-[#C8A36A]" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs text-[#F7F4EC]">
          <span className="font-mono font-semibold text-[#C8A36A]">
            {isSubagent
              ? `Subagent · ${subagentReport?.roleTitle ?? subagentReport?.role ?? part.name}`
              : isTerminalTool
                ? `$ ${part.name}`
                : part.name}
          </span>
          {commandPreview ? (
            <span className="ml-2 font-mono text-[#C4BAA6]">
              {commandPreview}
            </span>
          ) : output ? (
            <span className="ml-2 text-[#C4BAA6]">{output}</span>
          ) : null}
        </span>
        {subagentReport?.durationMs ? (
          <span className="font-mono text-[10px] text-[#C4BAA6]">{subagentReport.durationMs}ms</span>
        ) : subagentReport?.status ? (
          <span className="font-mono text-[10px] text-[#C4BAA6]">{subagentReport.status}</span>
        ) : null}
        <Badge variant={failed ? "destructive" : "secondary"}>
          {failed
            ? "Failed"
            : needsApproval
              ? "Approval Needed"
              : done
                ? "Done"
                : "Running"}
        </Badge>
      </summary>

      <div className="space-y-3 border-t border-[#C8A36A]/15 px-3.5 py-3">
        {subagentReport ? (
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#C4BAA6]">
              <span>Task: <strong className="text-[#F7F4EC]">{subagentReport.task ?? part.name}</strong></span>
              <span className="font-mono text-[10px]">
                {subagentReport.taskId ? `Task: ${subagentReport.taskId}` : subagentReport.sessionId ? `Session: ${subagentReport.sessionId}` : null}
              </span>
            </div>
            {subagentReport.reason ? <p className="text-[11px] text-[#C4BAA6]"><strong>Reason:</strong> {subagentReport.reason}</p> : null}
            {subagentReport.question ? <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-100"><strong>Needs reply:</strong> {subagentReport.question}</div> : null}
            {subagentReport.error ? <p className="text-[11px] text-red-300">{subagentReport.error}</p> : null}
            {Array.isArray(subagentReport.findings) && subagentReport.findings.length ? (
              <ul className="list-disc space-y-1 pl-4 text-[#F7F4EC]">{subagentReport.findings.map((finding, idx) => <li key={idx}>{finding}</li>)}</ul>
            ) : null}
            {subagentReport.result ? <Block value={subagentReport.result} /> : null}
            {subagentReport.recommendation ? (
              <div className="rounded-lg border border-[#C8A36A]/25 bg-[#07111A]/80 px-3 py-2 text-[11px] text-[#C8A36A]"><strong>Recommendation:</strong> {subagentReport.recommendation}</div>
            ) : null}
            {Array.isArray((subagentReport as any).tasks) ? <Block value={(subagentReport as any).tasks} /> : null}
            {subagentReport.taskId && onQuickReply ? (
              <div className="flex flex-wrap gap-2 pt-1">
                {subagentReport.question ? (
                  <button type="button" onClick={() => onQuickReply(`Compare subagent task ${subagentReport.taskId} (reason: ${JSON.stringify(subagentReport.reason ?? "")}, question: ${JSON.stringify(subagentReport.question ?? "")}) to our chat context and reply_subagent with the answer or terminate if unnecessary.`)} className="rounded-lg border border-[#C8A36A]/30 px-2.5 py-1 text-xs text-[#C8A36A] hover:bg-[#082840]">Reply from chat context</button>
                ) : null}
                <button type="button" onClick={() => onQuickReply(`Call destroy_subagent for taskId "${subagentReport.taskId}".`)} className="rounded-lg border border-red-400/30 px-2.5 py-1 text-xs text-red-300 hover:bg-red-500/10">Destroy subagent</button>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            <div>
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#C4BAA6]">
                {isTerminalTool ? "Command / Input" : "Input"}
              </p>
              <Block value={part.state.input} />
            </div>
            {output ? (
              <div>
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#C4BAA6]">
                  {isTerminalTool ? "Terminal Output" : "Output"}
                </p>
                <Block value={output} />
              </div>
            ) : null}
          </>
        )}

        {needsApproval && onQuickReply ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#C8A36A]/40 bg-[#07111A]/90 px-3 py-2">
            <span className="text-xs text-[#F7F4EC]">
              Safe Frame gated this operation. Approve to re-run with{" "}
              <code className="text-[#C8A36A]">confirmed: true</code>?
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  onQuickReply(
                    `Approved: please run ${part.name} with confirmed: true for the proposed scope.`
                  )
                }
                className="rounded-lg bg-[#C8A36A] px-3 py-1 text-xs font-semibold text-[#07111A] transition hover:bg-[#d8b67e]"
              >
                Approve & Run
              </button>
              <button
                type="button"
                onClick={() =>
                  onQuickReply(`Cancel ${part.name}: do not apply this change.`)
                }
                className="rounded-lg border border-[#C8A36A]/30 px-2.5 py-1 text-xs text-[#C4BAA6] hover:text-[#F7F4EC]"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {part.state.status === "error" ? (
          <Block value={part.state.error.message} />
        ) : null}
      </div>
    </details>
  );
}

function Markdown({ text }: { text: string }) {
  return (
    <Streamdown
      className="sd-theme text-sm leading-6 text-[#F7F4EC]"
      plugins={{ code }}
      controls={false}
    >
      {text}
    </Streamdown>
  );
}

function Reasoning({ text, open = false }: { text: string; open?: boolean }) {
  return (
    <details
      className="rounded-xl border border-[#C8A36A]/20 bg-[#082840]/30 px-3.5 py-2"
      open={open}
    >
      <summary className="cursor-pointer list-none text-xs font-semibold text-[#C8A36A]">
        Thinking
      </summary>
      <p className="mt-2 whitespace-pre-wrap text-xs italic leading-5 text-[#C4BAA6]">
        {text}
      </p>
    </details>
  );
}

function Avatar() {
  return (
    <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-[#C8A36A]/40 bg-[#082840] text-[#C8A36A] shadow-sm">
      <ScalesIcon size={17} weight="duotone" />
    </div>
  );
}

function AssistantMessage({
  message,
  live,
  onQuickReply
}: {
  message: Assistant;
  live: LiveText | undefined;
  onQuickReply?: (text: string) => void;
}) {
  const streaming = message.time.completed === undefined;
  const onlyReasoning =
    !streaming &&
    !message.content.some(
      (part) => part.type === "tool" || (part.type === "text" && part.text)
    );
  const texts = partTexts(live, message, "text");
  const reasonings = partTexts(live, message, "reasoning");
  const ordinals = { text: 0, reasoning: 0 };
  return (
    <div className="flex items-start gap-3">
      <Avatar />
      <div className="min-w-0 flex-1 space-y-3">
        {message.content.map((part, index) => {
          const key = `${message.id}-${index}`;
          switch (part.type) {
            case "text": {
              const text = texts[ordinals.text++] ?? "";
              return text ? <Markdown key={key} text={text} /> : null;
            }
            case "reasoning": {
              const text = reasonings[ordinals.reasoning++] ?? "";
              return text ? (
                <Reasoning key={key} text={text} open={onlyReasoning} />
              ) : null;
            }
            case "tool":
              return (
                <ToolCard
                  key={key}
                  part={part}
                  onQuickReply={onQuickReply}
                />
              );
          }
        })}
        {reasonings
          .slice(ordinals.reasoning)
          .map((text, index) =>
            text ? (
              <Reasoning key={`live-reasoning-${index}`} text={text} />
            ) : null
          )}
        {texts
          .slice(ordinals.text)
          .map((text, index) =>
            text ? <Markdown key={`live-text-${index}`} text={text} /> : null
          )}
        {streaming ? <span className="streaming-cursor" /> : null}
        {message.error ? (
          <div
            role="alert"
            className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300"
          >
            {message.error.message}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Message({
  message,
  live,
  onQuickReply
}: {
  message: OpenCodeMessage;
  live: Readonly<Record<string, LiveText>>;
  onQuickReply?: (text: string) => void;
}) {
  switch (message.type) {
    case "user":
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md border border-[#C8A36A]/35 bg-[#082840] px-4 py-2.5 text-sm leading-relaxed text-[#F7F4EC] shadow-md">
            {message.text}
          </div>
        </div>
      );
    case "assistant":
      return (
        <AssistantMessage
          message={message}
          live={live[message.id]}
          onQuickReply={onQuickReply}
        />
      );
    case "synthetic":
      return (
        <p className="text-center text-xs text-[#C4BAA6]">
          {message.description ?? message.text}
        </p>
      );
    case "compaction":
      return (
        <p className="text-center text-xs text-[#C4BAA6]">
          {message.status === "running"
            ? "Summarizing earlier messages…"
            : message.status === "failed"
              ? "Summarizing earlier messages failed"
              : "Earlier messages were summarized for the model"}
        </p>
      );
    case "idle":
      return message.outcome === "succeeded" ? null : (
        <p className="text-center text-xs text-[#C4BAA6]">
          Run {message.outcome}
        </p>
      );
    default:
      return null;
  }
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

const STUDIO_LOCKED_PREVIEW_BY_INDUSTRY: Readonly<Record<string, string>> = {
  general:
    "【Layer 1 — Global Egyptian Arabic Identity (Code-Locked)】\nإنت مساعد صوتي مصري محترف بتتكلم عامية مصرية قاهرية طبيعية ومختصرة. ممنوع استخدام الفصحى أو اللهجات الخليجية/الشامية أو رموز Markdown.\n\n【Layer 2 — General Receptionist Guardrails (Code-Locked)】\nساعد العميل في الاستفسارات العامة وتحديد المواعيد بدقة.",
  healthcare:
    "【Layer 1 — Global Egyptian Arabic Identity (Code-Locked)】\nإنت مساعد صوتي مصري محترف بتتكلم عامية مصرية قاهرية طبيعية ومختصرة. ممنوع استخدام الفصحى أو اللهجات الخليجية/الشامية أو رموز Markdown.\n\n【Layer 2 — Healthcare & Clinic Guardrails (Code-Locked)】\nممنوع تقديم أي تشخيص طبي أو وصف أدوية. في حالات الطوارئ وجّه العميل فوراً للإسعاف (123).",
  real_estate:
    "【Layer 1 — Global Egyptian Arabic Identity (Code-Locked)】\nإنت مساعد صوتي مصري محترف بتتكلم عامية مصرية قاهرية طبيعية ومختصرة.\n\n【Layer 2 — Real Estate Sales Guardrails (Code-Locked)】\nوضّح المساحات وأنظمة السداد المعلنة فقط بدون وعود استثمارية غير موثقة.",
  legal:
    "【Layer 1 — Global Egyptian Arabic Identity (Code-Locked)】\nإنت مساعد صوتي مصري محترف بتتكلم عامية مصرية قاهرية طبيعية ومختصرة.\n\n【Layer 2 — Legal Intake Guardrails (Code-Locked)】\nممنوع تقديم فتوى أو استشارة قانونية ملزمة في المكالمة. اجمع نوع القضية وحدد موعد استشارة رسمية.",
  ecommerce:
    "【Layer 1 — Global Egyptian Arabic Identity (Code-Locked)】\nإنت مساعد صوتي مصري محترف بتتكلم عامية مصرية قاهرية طبيعية ومختصرة.\n\n【Layer 2 — E-Commerce Guardrails (Code-Locked)】\nساعد العميل في متابعة الطلبات وسياسة الاستبدال والاسترجاع المعلنة فقط."
};
function QuestionCard({ form, onReply }: { form: QuestionForm; onReply: (id: string, answer: Record<string, string | string[]>) => void }) {
  const [selected, setSelected] = useState<Record<string, string | string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const answer: Record<string, string | string[]> = {};
  for (const field of form.fields) {
    const other = (custom[field.key] ?? "").trim();
    const value = selected[field.key];
    answer[field.key] = field.type === "multiselect"
      ? [...(Array.isArray(value) ? value : []), ...(other ? [other] : [])]
      : other || (typeof value === "string" ? value : "");
  }
  const ready = form.fields.length > 0 && Object.values(answer).every((value) => Array.isArray(value) ? value.length > 0 : Boolean(value));
  return (
    <form aria-label="سؤال من الوكيل" onSubmit={(event) => { event.preventDefault(); if (ready) onReply(form.id, answer); }} className="rounded-xl border border-[#C8A36A]/50 bg-[#082840] p-4 text-[#F7F4EC]">
      <p className="mb-2 font-semibold">الوكيل منتظر إجابتك</p>
      {form.fields.map((field) => (
        <fieldset key={field.key} className="mb-3 space-y-2">
          <legend className="font-medium">{field.description || field.title || field.key}</legend>
          {(field.options ?? []).map((option) => (
            <label key={option.value} className="flex items-start gap-2 text-sm">
              <input name={`${form.id}-${field.key}`} type={field.type === "multiselect" ? "checkbox" : "radio"} value={option.value}
                checked={field.type === "multiselect" ? Array.isArray(selected[field.key]) && (selected[field.key] as string[]).includes(option.value) : selected[field.key] === option.value}
                onChange={(event) => {if(field.type === "string") setCustom((current) => ({...current,[field.key]:""}));setSelected((current) => ({...current, [field.key]: field.type === "multiselect" ? (event.target.checked ? [...(Array.isArray(current[field.key]) ? current[field.key] as string[] : []), option.value] : (Array.isArray(current[field.key]) ? current[field.key] as string[] : []).filter((value) => value !== option.value)) : option.value}));}} />
              <span>{option.label || option.value}{option.description ? <small className="block text-[#C4BAA6]">{option.description}</small> : null}</span>
            </label>
          ))}
          {field.custom || !field.options?.length ? <label className="block text-sm">إجابة أخرى
            <input name={`${form.id}-${field.key}-custom`} maxLength={1000} value={custom[field.key] ?? ""} onChange={(event) => setCustom((current) => ({...current, [field.key]: event.target.value}))} className="mt-1 block w-full rounded border border-[#C8A36A]/40 bg-[#07111A] p-2" />
          </label> : null}
        </fieldset>
      ))}
      <button type="submit" disabled={!ready} className="rounded bg-[#C8A36A] px-4 py-2 text-[#07111A] disabled:opacity-40">إرسال الإجابة ومتابعة المهمة</button>
    </form>
  );
}

function App() {
  const [object] = useState(getObject);
  // Reopen the selected conversation after a refresh or subagent update.
  const [session, setSession] = useState(() => localStorage.getItem(SESSION_KEY) || "");
  const [sessionSelected, setSessionSelected] = useState(() => Boolean(localStorage.getItem(SESSION_KEY)));
  const [prompt, setPrompt] = useState("");
  const [sessionsOpen, setSessionsOpen] = useState(
    () => window.matchMedia("(min-width: 1024px)").matches
  );
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpAuthEnv, setMcpAuthEnv] = useState("");
  const [fileTabs, setFileTabs] = useState<Array<{
    path: string;
    content: string;
    size: number;
    modifiedAt: number;
  }>>([]);
  const [activeTab, setActiveTab] = useState("chat");
  const [studioSubTab, setStudioSubTab] = useState<"builder" | "playground" | "gates" | "traces">("builder");
  const [selectedSlug, setSelectedSlug] = useState("alex-pilot-01");
  const [draftSlug, setDraftSlug] = useState("alex-pilot-01");
  const [draftName, setDraftName] = useState("Alexandria Dental & Implant Center");
  const [draftKind, setDraftKind] = useState<"voice_agent" | "worker_app" | "mcp_tool" | "web_app">("voice_agent");
  const [draftIndustry, setDraftIndustry] = useState("healthcare");
  const [draftVoiceId, setDraftVoiceId] = useState("2DkHmQavK9V2UzTYrMYT");
  const [draftGreeting, setDraftGreeting] = useState(
    "أهلاً بحضرتك في مركز إسكندرية للأسنان بسموحة، أقدر أساعدك بحجز كشف أو استفسار النهارده؟"
  );
  const [draftCustomization, setDraftCustomization] = useState(
    "العيادة في سموحة بالإسكندرية. الكشف العام بـ 350 جنيه، ونرحب بحجز الكشوفات والاستفسار عن المواعيد فقط."
  );
  const [draftKnowledge, setDraftKnowledge] = useState(
    "مواعيد العمل يومياً من 10 صباحاً حتى 10 مساءً ما عدا الجمعة.\nالعنوان: 14 شارع فوزي معاذ، سموحة، الإسكندرية."
  );
  const [draftNotes, setDraftNotes] = useState("Refine Egyptian Arabic greeting and pricing FAQ");
  const [selectedVersionPointer, setSelectedVersionPointer] = useState(1);
  const [simInputText, setSimInputText] = useState(
    "أهلاً، أنا رقمي 01012345678 وعايز أعرف تفاصيل الأسعار والمواعيد"
  );
  const [abCompareEnabled, setAbCompareEnabled] = useState(false);
  const [abVersionA, setAbVersionA] = useState(1);
  const [abVersionB, setAbVersionB] = useState(1);
  const [pendingAttachments, setPendingAttachments] = useState<File[]>([]);
  const [voiceCallId, setVoiceCallId] = useState("call_demo_01");
  const [voiceHonorifics, setVoiceHonorifics] = useState(0);
  const [voiceMsaHits, setVoiceMsaHits] = useState(0);
  const [voiceLlmErrors, setVoiceLlmErrors] = useState(0);
  const [voiceTurns, setVoiceTurns] = useState(6);
  const [voiceResolved, setVoiceResolved] = useState(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const workspaceUploadRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const followTranscriptRef = useRef(true);

  const handleUnknownSession = useCallback(() => {
    localStorage.removeItem(SESSION_KEY);
    setSessionSelected(false);
    setSession("");
  }, []);
  const clearSession = handleUnknownSession;

  const {
    status,
    messages,
    busy,
    pending,
    questions,
    permissions,
    replyPermission,
    compacting,
    compactStatus,
    compact,
    replyQuestion,
    sessions,
    modelRouter,
    mcpServers,
    diagnostics,
    voiceCorrelation,
    factoryState,
    factoryStatus,
    manageMcp,
    refreshDiagnostics,
    correlateVoiceCall,
    workspaceEntries,
    transferStatus,
    workspacePath,
    workspaceFile,
    browseWorkspace,
    uploadWorkspaceFile,
    downloadWorkspaceFile,
    openWorkspaceFile,
    refreshFactory,
    publishFactoryProject,
    activateFactoryVersion,
    rollbackFactoryProject,
    diffFactoryVersions,
    simulateFactoryTurn,
    runFactoryGates,
    exportFactoryBundle,
    live,
    error,
    submit: submitPrompt,
    abort,
    create,
    removeSession,
    subagentTasks,
    refreshSubagents,
    startSubagentTask,
    replySubagentTask,
    destroySubagentTask,
    setModelPolicy,
    fail,
    clearError
  } = useOpenCodeSession(object, session, handleUnknownSession);

  const connected = status === "open";
  const hasLiveDeltas = Object.keys(live).length > 0;

  useEffect(() => {
    const project = factoryState?.projects.find((p) => p.slug === selectedSlug);
    if (!project) return;
    const activeVer =
      project.versions.find((v) => v.version === project.activeVersion) ??
      project.versions[project.versions.length - 1];
    if (!activeVer) return;
    setDraftSlug(project.slug);
    setDraftName(project.name);
    setDraftKind(project.kind);
    setDraftIndustry(activeVer.industry);
    setDraftVoiceId(activeVer.voiceId);
    setDraftGreeting(activeVer.greeting);
    setDraftCustomization(activeVer.tenantCustomization);
    setDraftKnowledge(activeVer.knowledgeText);
    setSelectedVersionPointer(project.activeVersion);
    setAbVersionA(Math.max(1, project.activeVersion - 1));
    setAbVersionB(project.activeVersion);
  }, [factoryState?.projects, selectedSlug]);

  // Throttle scroll behavior: use instant scroll during high-frequency token deltas
  // to avoid layout thrashing, and smooth scroll on message boundaries.
  useEffect(() => {
    if (followTranscriptRef.current) {
      endRef.current?.scrollIntoView({
        behavior: hasLiveDeltas ? "instant" : "smooth"
      });
    }
  }, [session, messages.length, hasLiveDeltas, busy]);

  useEffect(() => {
    if (!workspaceFile) return;
    setFileTabs((current) => {
      const next = current.filter((file) => file.path !== workspaceFile.path);
      return [...next, workspaceFile];
    });
    setActiveTab(workspaceFile.path);
  }, [workspaceFile]);

  const choose = useCallback((next: string) => {
    followTranscriptRef.current = true;
    localStorage.setItem(SESSION_KEY, next);
    setSessionSelected(true);
    setSessionsOpen(false);
    setSession(next);
  }, []);

  // Global keyboard shortcuts: Ctrl/Cmd+K -> New chat, Escape -> close drawers/popovers
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (connected) {
          create().then(choose, fail);
        }
      } else if (event.key === "Escape") {
        setModelSettingsOpen(false);
        if (window.innerWidth < 1024) {
          setSessionsOpen(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [connected, create, choose, fail]);

  const queued = pending.filter((operation) => operation.status === "queued");
  const activeModelId = modelRouter?.activeModel.id ?? MODEL;
  const activeModelShort = activeModelId.split("/").at(-1) ?? "glm-4.7-flash";
  const routerConfig = modelRouter?.config;
  const availableModels =
    routerConfig?.providers
      .filter((provider) => provider.enabled)
      .flatMap((provider) =>
        provider.models.map((model) => ({ providerId: provider.id, model }))
      ) ?? [];

  const submit = async (whenBusy: "followUp" | "steer" = busy ? "steer" : "followUp") => {
    const text = prompt.trim();
    if ((!text && pendingAttachments.length === 0) || !connected) return;
    const files = [...pendingAttachments];
    setPrompt("");
    setPendingAttachments([]);
    try {
      const attachments = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          contentBase64: await fileToBase64(file)
        }))
      );
      submitPrompt(text, whenBusy, attachments);
      if (!sessionSelected) {
        choose(ROOT_SESSION);
      }
    } catch (cause) {
      fail(cause);
    }
  };

  const handleQuickReply = useCallback(
    (text: string) => {
      if (!connected) return;
      submitPrompt(text, busy ? "steer" : "followUp");
      if (!sessionSelected) {
        choose(ROOT_SESSION);
      }
    },
    [connected, busy, sessionSelected, choose, submitPrompt]
  );

  const unseen = Object.entries(live).filter(
    ([id]) => !messages.some((message) => message.id === id)
  );
  const visible = messages.filter(
    (message) => message.type !== "idle" || message.outcome !== "succeeded"
  );
  const empty =
    !sessionSelected ||
    (visible.length === 0 && unseen.length === 0 && !busy);
  const waiting =
    busy &&
    unseen.length === 0 &&
    !messages.some(
      (message) =>
        message.type === "assistant" && message.time.completed === undefined
    );
  const activeFile = fileTabs.find((file) => file.path === activeTab);
  const workspaceParent =
    workspacePath === "/workspace"
      ? "/workspace"
      : workspacePath.split("/").slice(0, -1).join("/") || "/workspace";

  /** Shared Kimi-style Composer Box */
  const renderComposer = () => (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="w-full"
    >
      <div className="mizan-prompt-box">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          disabled={!connected}
          className="hidden"
          aria-label="Attach files"
          onChange={(event) => {
            const incoming = Array.from(event.target.files ?? []);
            const valid = incoming.filter((file) => file.size <= 2 * 1024 * 1024);
            const combined = [...pendingAttachments, ...valid];
            const limited = combined.slice(0, 3);
            const total = limited.reduce((sum, file) => sum + file.size, 0);
            if (valid.length !== incoming.length) {
              fail(new Error("Each attachment must be 2 MiB or smaller."));
            } else if (combined.length > 3) {
              fail(new Error("Attach up to 3 files per message."));
            } else if (total > 4 * 1024 * 1024) {
              fail(new Error("Total attachments are limited to 4 MiB per message."));
            } else {
              setPendingAttachments(limited);
            }
            event.target.value = "";
          }}
        />
        {pendingAttachments.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {pendingAttachments.map((file, index) => (
              <span key={file.name + "-" + file.lastModified + "-" + index} className="mizan-attachment-chip">
                <FileIcon size={13} />
                <span className="max-w-40 truncate">{file.name}</span>
                <button type="button" aria-label={"Remove " + file.name} onClick={() => setPendingAttachments((current) => current.filter((item) => item !== file))}>
                  <XIcon size={13} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <InputArea
          value={prompt}
          onValueChange={setPrompt}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={
            busy
              ? "Send guidance to the running agent..."
              : "Ask anything, delegate a subagent, or task Mizan Coding Agent..."
          }
          aria-label="Message Mizan Coding Agent"
          disabled={!connected}
          rows={empty ? 3 : 2}
          className="w-full !border-0 !bg-transparent text-sm !text-[#F7F4EC] placeholder:!text-[#C4BAA6]/65 !shadow-none !ring-0 !outline-none focus:!ring-0"
        />

        {/* Composer Bottom Toolbar */}
        <div className="mt-2 flex items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!connected}
              onClick={() => fileInputRef.current?.click()}
              title="Attach files to this message"
              aria-label="Attach files"
              className="inline-flex size-7 items-center justify-center rounded-full border border-[#C8A36A]/30 bg-[#082840]/70 text-[#C8A36A] transition hover:border-[#C8A36A] hover:bg-[#C8A36A]/15"
            >
              <PaperclipIcon size={14} />
            </button>
            <button
              type="button"
              onClick={() =>
                setPrompt(
                  "Use invoke_subagent with role 'researcher' to inspect /workspace and summarize the architecture."
                )
              }
              title="Delegate to Researcher Subagent"
              className="inline-flex size-7 items-center justify-center rounded-full border border-[#C8A36A]/30 bg-[#082840]/70 text-[#C8A36A] transition hover:border-[#C8A36A] hover:bg-[#C8A36A]/15"
            >
              <SparkleIcon size={14} weight="fill" />
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setModelSettingsOpen((open) => !open)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#C8A36A]/25 bg-[#07111A]/70 px-2.5 py-1 text-xs font-medium text-[#C4BAA6] transition hover:border-[#C8A36A]/60 hover:text-[#F7F4EC]"
              title="Configure Model Router"
            >
              <LightningIcon size={12} weight="fill" className="text-[#C8A36A]" />
              <span>{activeModelShort}</span>
            </button>

            <button type="button" disabled={!connected || busy || compacting} onClick={compact} title="تلخيص سياق المحادثة مع إبقاء الرسائل في السجل" className="rounded-full border border-[#C8A36A]/40 px-3 py-1 text-xs text-[#F7F4EC] disabled:opacity-40">{compacting ? "جاري التلخيص…" : "تلخيص السياق"}</button>
            {busy ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={prompt.trim() === "" && pendingAttachments.length === 0}
                  onClick={() => submit("steer")}
                  className="rounded-full border border-[#C8A36A]/40 bg-[#082840] px-3 py-1 text-xs font-medium text-[#F7F4EC] disabled:opacity-40"
                >
                  Steer
                </button>
                <button
                  type="button"
                  aria-label="Stop"
                  onClick={abort}
                  className="mizan-send-btn !bg-red-500/90 !text-white"
                >
                  <StopIcon size={15} weight="fill" />
                </button>
              </div>
            ) : (
              <button
                type="submit"
                aria-label="Send message"
                disabled={!connected || (prompt.trim() === "" && pendingAttachments.length === 0)}
                className="mizan-send-btn"
              >
                <ArrowUpIcon size={16} weight="bold" />
              </button>
            )}
          </div>
        </div>

        {/* Sub-bar inside composer */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#C8A36A]/15 pt-2 text-xs text-[#C4BAA6]">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => {
                setSessionsOpen(true);
                browseWorkspace("/workspace");
              }}
              className="inline-flex items-center gap-1.5 transition hover:text-[#F7F4EC]"
            >
              <FolderOpenIcon size={14} className="text-[#C8A36A]" />
              <span>Choose workspace</span>
            </button>
            <button
              type="button"
              onClick={() => setMcpOpen((open) => !open)}
              className="inline-flex items-center gap-1.5 transition hover:text-[#F7F4EC]"
            >
              <PlugsIcon size={14} className="text-[#C8A36A]" />
              <span>External MCP</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab("diagnostics");
                refreshDiagnostics(true);
              }}
              className="inline-flex items-center gap-1.5 transition hover:text-[#F7F4EC]"
            >
              <ShieldCheckIcon size={14} className="text-[#C8A36A]" />
              <span>Diagnostics & Voice</span>
            </button>
          </div>
          <span className="font-mono text-[11px] text-[#C4BAA6]/75">
            {diagnostics?.adaptiveSummary.currentPhase ?? "DISCOVERY_INSPECT"} · Safe Frame
          </span>
        </div>
      </div>
    </form>
  );

  return (
    <div className="mizan-kimi-shell">
      {/* Left Collapsible Sidebar */}
      {sessionsOpen ? (
        <button
          type="button"
          aria-label="Close sidebar"
          className="mizan-sidebar-backdrop"
          onClick={() => setSessionsOpen(false)}
        />
      ) : null}
      {sessionsOpen ? (
        <aside className="mizan-sidebar shrink-0" aria-label="Mizan Sidebar">
          {/* Sidebar Top Brand & Collapse */}
          <div className="mb-3 flex items-center justify-between px-1">
            <div className="flex items-center gap-2">
              <MizanBrandMark size={18} />
              <div className="leading-tight">
                <span className="block font-serif text-sm font-semibold tracking-wider text-[#F7F4EC]">
                  MIZAN
                </span>
                <span className="block text-[10px] text-[#C8A36A]">
                  Coding Agent
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSessionsOpen(false)}
              aria-label="Collapse sidebar"
              className="inline-flex size-7 items-center justify-center rounded-lg text-[#C4BAA6] hover:bg-[#082840] hover:text-[#F7F4EC]"
            >
              <ListIcon size={16} />
            </button>
          </div>

          {/* New Chat Button with Ctrl K badge */}
          <button
            type="button"
            disabled={!connected}
            onClick={() => {
              create().then(choose, fail);
            }}
            className="mizan-sidebar-new-chat mb-3"
          >
            <span className="inline-flex items-center gap-2">
              <PlusIcon size={15} weight="bold" className="text-[#C8A36A]" />
              <span>New chat</span>
            </span>
            <kbd className="rounded border border-[#C8A36A]/30 bg-[#07111A]/60 px-1.5 py-0.5 font-mono text-[10px] text-[#C4BAA6]">
              Ctrl K
            </kbd>
          </button>

          {/* Tool Navigation */}
          <div className="space-y-0.5 border-b border-[#C8A36A]/15 pb-3">
            <button
              type="button"
              onClick={() => {
                setActiveTab("studio");
                refreshFactory();
                if (window.innerWidth < 1024) setSessionsOpen(false);
              }}
              className="mizan-sidebar-nav-item w-full justify-between text-left"
              data-active={activeTab === "studio"}
            >
              <span className="inline-flex items-center gap-2.5">
                <SparkleIcon size={15} weight="fill" className="text-[#C8A36A]" />
                <span>Studio Factory (OTA)</span>
              </span>
              <span className="rounded bg-[#C8A36A]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#C8A36A]">
                {factoryState?.projects.length ?? 3} proj
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                startSubagentTask(
                  "worker_auditor",
                  "Audit Cloudflare Worker bindings, Durable Object state, and latency metrics.",
                  "Sidebar Subagents & Audit button"
                );
                handleQuickReply(
                  "Use invoke_subagent with role 'worker_auditor' to inspect our Cloudflare Worker bindings and latency metrics."
                );
                setActiveTab("chat");
                if (window.innerWidth < 1024) setSessionsOpen(false);
              }}
              className="mizan-sidebar-nav-item w-full text-left"
            >
              <BrainIcon size={15} className="text-[#C8A36A]" />
              <span>Subagents &amp; Audit</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab("diagnostics");
                refreshDiagnostics(true);
                if (window.innerWidth < 1024) setSessionsOpen(false);
              }}
              className="mizan-sidebar-nav-item w-full justify-between text-left"
              data-active={activeTab === "diagnostics"}
            >
              <span className="inline-flex items-center gap-2.5">
                <ShieldCheckIcon size={15} className="text-[#C8A36A]" />
                <span>Diagnostics &amp; Voice</span>
              </span>
              <span className="rounded bg-[#C8A36A]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#C8A36A]">
                {diagnostics?.overallStatus ?? "live"}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setMcpOpen((open) => !open)}
              className="mizan-sidebar-nav-item w-full text-left"
              aria-expanded={mcpOpen}
            >
              <PlugsIcon size={15} className="text-[#C8A36A]" />
              <span>External MCP Services</span>
            </button>
            <button
              type="button"
              onClick={() => {
                handleQuickReply(
                  "Inspect GitHub repository files and recent Pull Requests using github_list_files."
                );
                setActiveTab("chat");
                if (window.innerWidth < 1024) setSessionsOpen(false);
              }}
              className="mizan-sidebar-nav-item w-full text-left"
            >
              <GitBranchIcon size={15} className="text-[#C8A36A]" />
              <span>GitHub &amp; PRs</span>
            </button>
            <button
              type="button"
              onClick={() => {
                handleQuickReply(
                  "Check MizanDevSandbox container readiness and list /workspace/projects files."
                );
                setActiveTab("chat");
                if (window.innerWidth < 1024) setSessionsOpen(false);
              }}
              className="mizan-sidebar-nav-item w-full justify-between text-left"
            >
              <span className="inline-flex items-center gap-2.5">
                <TerminalIcon size={15} className="text-[#C8A36A]" />
                <span>Linux Sandbox</span>
              </span>
              <span className="rounded bg-[#C8A36A]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#C8A36A]">
                DO
              </span>
            </button>
          </div>

          {mcpOpen ? (
            <section className="mt-3 border-b border-[#C8A36A]/15 pb-3" aria-label="External MCP services">
              <div className="mb-2 flex items-center justify-between px-2">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#C4BAA6]/70">Remote MCP</p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => manageMcp({ type: "mcp_probe" })}
                    className="text-[11px] text-[#C8A36A]"
                  >
                    Probe
                  </button>
                  <button
                    type="button"
                    onClick={() => manageMcp({ type: "mcp_list" })}
                    className="text-[11px] text-[#C8A36A]"
                  >
                    Refresh
                  </button>
                </div>
              </div>
              <form
                className="space-y-2 px-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!mcpName.trim() || !mcpUrl.trim()) return;
                  manageMcp({
                    type: "mcp_add",
                    name: mcpName,
                    url: mcpUrl,
                    ...(mcpAuthEnv.trim() ? { authHeaderEnv: mcpAuthEnv.trim() } : {})
                  });
                  setMcpName("");
                  setMcpUrl("");
                  setMcpAuthEnv("");
                }}
              >
                <input value={mcpName} onChange={(event) => setMcpName(event.target.value)} placeholder="Server name" aria-label="MCP server name" className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#07111A] px-2.5 py-2 text-xs text-[#F7F4EC] placeholder:text-[#C4BAA6]/60" />
                <input value={mcpUrl} onChange={(event) => setMcpUrl(event.target.value)} placeholder="https://example.com/mcp" aria-label="Remote MCP URL" type="url" className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#07111A] px-2.5 py-2 text-xs text-[#F7F4EC] placeholder:text-[#C4BAA6]/60" />
                <input value={mcpAuthEnv} onChange={(event) => setMcpAuthEnv(event.target.value)} placeholder="Optional Secret Env (e.g. GITHUB_TOKEN)" aria-label="Optional secret env variable name" className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#07111A] px-2.5 py-2 font-mono text-xs text-[#F7F4EC] placeholder:text-[#C4BAA6]/60" />
                <button type="submit" disabled={!connected || !mcpName.trim() || !mcpUrl.trim()} className="w-full rounded-lg border border-[#C8A36A]/40 bg-[#C8A36A]/15 px-3 py-2 text-xs font-semibold text-[#F7F4EC] disabled:opacity-40">Add remote server</button>
              </form>
              <div className="mt-3 space-y-2 px-2">
                {mcpServers.length === 0 ? <p className="text-xs text-[#C4BAA6]/70">No external MCP servers connected yet.</p> : mcpServers.map((server) => (
                  <div key={server.name} className="rounded-lg border border-[#C8A36A]/20 bg-[#082840]/45 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-semibold text-[#F7F4EC]">{server.name}</span>
                      <span className="shrink-0 text-[10px] text-[#C8A36A]">
                        {server.status ?? (server.enabled ? "starting" : "disabled")}
                        {server.latencyMs !== undefined ? ` · ${server.latencyMs}ms` : ""}
                      </span>
                    </div>
                    <p className="mt-1 truncate font-mono text-[10px] text-[#C4BAA6]/70">{server.url}</p>
                    {server.healthError ? (
                      <p className="mt-1 text-[10px] text-red-300">{server.healthError}</p>
                    ) : null}
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <button type="button" disabled={!connected} onClick={() => manageMcp({ type: "mcp_set_enabled", name: server.name, enabled: !server.enabled })} className="text-[11px] text-[#C8A36A]">{server.enabled ? "Disable" : "Enable"}</button>
                      <button type="button" disabled={!connected} onClick={() => manageMcp({ type: "mcp_probe", name: server.name })} className="text-[11px] text-[#C4BAA6] hover:text-[#F7F4EC]">Test</button>
                      <button type="button" disabled={!connected} onClick={() => { if (window.confirm(`Remove MCP server “${server.name}”?`)) manageMcp({ type: "mcp_remove", name: server.name }); }} className="text-[11px] text-red-300">Remove</button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Workspace Section */}
          <div className="mizan-workspace-browser mt-3 border-b border-[#C8A36A]/15 pb-3">
            <div className="mb-2 flex items-center justify-between px-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[#C4BAA6]/70">Workspace</p>
              <div className="flex items-center gap-1">
              <input ref={workspaceUploadRef} type="file" className="hidden" aria-label="اختيار ملف للرفع" onChange={async (event) => {
                const input=event.currentTarget;const file=input.files?.[0];input.value="";
                if(!file)return;if(file.size>2*1024*1024){fail(new Error("الحد الأقصى للملف 2 ميجابايت"));return;}
                try {uploadWorkspaceFile(workspacePath,file.name,await fileToBase64(file));}catch(error){fail(error);}
              }} />
              <button type="button" disabled={!connected} onClick={() => workspaceUploadRef.current?.click()} className="rounded-md px-2 py-1 text-xs text-[#C8A36A] disabled:opacity-40">رفع ملف</button>
              <button type="button" aria-label="Refresh workspace files" title="Refresh" onClick={() => browseWorkspace(workspacePath)} className="rounded-md p-1 text-[#C8A36A] hover:bg-[#082840]">
                <RefreshIcon size={14} />
              </button>
              </div>
            </div>
            {transferStatus ? <p role="status" className="px-2 text-xs text-[#C4BAA6]">{transferStatus}</p> : null}
            <div className="mb-2 flex items-center gap-1 px-2">
              <button type="button" disabled={workspacePath === "/workspace"} onClick={() => browseWorkspace(workspaceParent)} className="rounded-md p-1 text-[#C8A36A] disabled:opacity-30" aria-label="Go to parent folder">
                <CaretLeftIcon size={14} />
              </button>
              <span className="min-w-0 truncate font-mono text-[10px] text-[#C4BAA6]/75">{workspacePath}</span>
            </div>
            <div className="max-h-56 space-y-0.5 overflow-y-auto px-1">
              {workspaceEntries.length === 0 ? (
                <p className="px-3 py-2 text-[11px] text-[#C4BAA6]/60">This folder is empty.</p>
              ) : workspaceEntries.map((entry) => (
                <div key={entry.path} className="flex items-center">
                <button
                  type="button"
                  title={entry.path}
                  onClick={() => {
                    if (entry.isDirectory) {
                      browseWorkspace(entry.path);
                    } else {
                      openWorkspaceFile(entry.path);
                      if (window.innerWidth < 1024) setSessionsOpen(false);
                    }
                  }}
                  className="mizan-workspace-entry"
                >
                  {entry.isDirectory ? <FolderIcon size={14} className="shrink-0 text-[#C8A36A]" /> : <FileTextIcon size={14} className="shrink-0 text-[#C4BAA6]" />}
                  <span className="min-w-0 flex-1 truncate">{entry.name}{entry.isDirectory ? "/" : ""}</span>
                </button>
                {!entry.isDirectory ? <button type="button" disabled={!connected} onClick={() => downloadWorkspaceFile(entry.path)} aria-label={`تنزيل ${entry.name}`} className="shrink-0 px-2 py-1 text-xs text-[#C8A36A] disabled:opacity-40">تنزيل</button> : null}
                </div>
              ))}
            </div>
          </div>

          {/* Subagent Tasks */}
          <div className="mt-3 border-b border-[#C8A36A]/15 pb-3">
            <div className="mb-2 flex items-center justify-between px-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-[#C4BAA6]/70">Subagent tasks</p>
              <button type="button" disabled={!connected} onClick={() => refreshSubagents()} className="rounded-md p-1 text-[#C8A36A] hover:bg-[#082840] disabled:opacity-40" aria-label="Refresh subagent tasks" title="Refresh">
                <RefreshIcon size={14} />
              </button>
            </div>
            <div className="mb-2 flex flex-wrap gap-1 px-2">
              {(
                [
                  ["factory_architect", "+ Architect", `Audit /workspace/projects/${selectedSlug}`],
                  ["red_team_evaluator", "+ Red-Team", `Stress-test ${selectedSlug} against PII & dialect drift`],
                  ["researcher", "+ Researcher", "Inspect /workspace files and summarize entry points"],
                  ["security_gate", "+ Security", "Scan /workspace for exposed secrets and traversal"]
                ] as const
              ).map(([role, label, defaultTask]) => (
                <button
                  key={role}
                  type="button"
                  disabled={!connected}
                  onClick={() => startSubagentTask(role, defaultTask, "Quick-launch from sidebar")}
                  className="rounded border border-[#C8A36A]/30 bg-[#082840]/60 px-1.5 py-0.5 text-[10px] text-[#C8A36A] hover:bg-[#C8A36A]/20 disabled:opacity-40"
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="max-h-56 space-y-1.5 overflow-y-auto px-1">
              {subagentTasks.length === 0 ? (
                <p className="px-2 py-1 text-[11px] text-[#C4BAA6]/60">Click a subagent button above to launch a background audit.</p>
              ) : subagentTasks.map((task) => (
                <div key={task.taskId} className="rounded-lg border border-[#C8A36A]/20 bg-[#082840]/45 p-2 text-[11px]">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-[#F7F4EC]">{task.roleTitle || task.role}</p>
                      <p className="truncate font-mono text-[10px] text-[#C4BAA6]/70">{task.taskId}</p>
                    </div>
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${task.status === "waiting_input" ? "bg-amber-500/20 text-amber-200" : task.status === "running" ? "bg-[#C8A36A]/20 text-[#C8A36A]" : task.status === "completed" ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"}`}>{task.status}</span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[#C4BAA6]">{task.task}</p>
                  {task.findings?.length ? (
                    <p className="mt-1 text-[10px] text-emerald-300">{task.findings[0]}</p>
                  ) : null}
                  {task.result ? (
                    <p className="mt-1 line-clamp-3 rounded bg-[#07111A]/80 p-1.5 font-mono text-[10px] text-[#F7F4EC]">{task.result}</p>
                  ) : null}
                  {task.question ? <p className="mt-1 rounded border border-amber-400/25 bg-amber-500/10 px-2 py-1 text-amber-100"><strong>Q:</strong> {task.question}</p> : null}
                  {task.error ? <p className="mt-1 text-red-300">{task.error}</p> : null}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {task.status === "waiting_input" || task.status === "running" ? (
                      <button type="button" disabled={!connected} onClick={() => {
                        const reply = window.prompt(`Reply to subagent ${task.taskId}${task.question ? `\nQuestion: ${task.question}` : ""}\n(Leave empty to cancel)`);
                        if (reply && reply.trim()) replySubagentTask(task.taskId, reply.trim(), false);
                      }} className="rounded border border-[#C8A36A]/30 px-2 py-0.5 text-[#C8A36A] disabled:opacity-40">Reply</button>
                    ) : null}
                    {task.status === "waiting_input" || task.status === "running" ? (
                      <button type="button" disabled={!connected} onClick={() => {
                        const note = window.prompt(`Terminate ${task.taskId} with note (optional):`, "Answered from main chat context / no longer needed");
                        if (note !== null) replySubagentTask(task.taskId, note || "Terminated from UI.", true);
                      }} className="rounded border border-amber-400/30 px-2 py-0.5 text-amber-200 disabled:opacity-40">Stop</button>
                    ) : null}
                    <button type="button" disabled={!connected} onClick={() => {
                      if (window.confirm(`Destroy subagent task ${task.taskId}?`)) destroySubagentTask(task.taskId);
                    }} className="rounded border border-red-400/30 px-2 py-0.5 text-red-300 disabled:opacity-40">Destroy</button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Chats / Sessions History */}
          <div className="mt-3 flex min-h-0 flex-1 flex-col">
            <p className="mb-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-[#C4BAA6]/70">
              Chats
            </p>
            <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
              {sessions.map((info) => (
                <div
                  key={info.id}
                  data-active={info.id === session}
                  className="mizan-sidebar-nav-item w-full gap-1 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => choose(info.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {info.busy ? (
                      <GearIcon size={13} className="shrink-0 animate-spin text-[#C8A36A]" />
                    ) : (
                      <span className="size-2 shrink-0 rounded-full bg-[#C8A36A]/50" />
                    )}
                    <span className="flex-1 truncate">
                      {info.title ??
                        (info.id === ROOT_SESSION ? "Main Session" : info.id.slice(-10))}
                    </span>
                    {info.parent ? <span className="text-[10px] text-[#C8A36A]">fork</span> : null}
                  </button>
                  <button
                    type="button"
                    disabled={!connected}
                    title="Delete chat"
                    aria-label={`Delete chat ${info.id}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!window.confirm("Delete this chat session?")) return;
                      void removeSession(info.id)
                        .then(() => {
                          if (info.id === session) clearSession();
                        })
                        .catch(fail);
                    }}
                    className="shrink-0 rounded p-1 text-[#C4BAA6]/70 hover:bg-red-500/10 hover:text-red-300 disabled:opacity-40"
                  >
                    <XIcon size={12} />
                  </button>
                </div>
              ))}
            </nav>
          </div>
        </aside>
      ) : null}

      {/* Main Content Area */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Chat">
        {/* Minimal Kimi-Style Top Header */}
        <header className="mizan-top-header shrink-0 px-4 py-3 sm:px-6">
          <div className="mx-auto flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              {!sessionsOpen ? (
                <button
                  type="button"
                  aria-label="Open sidebar"
                  onClick={() => setSessionsOpen(true)}
                  className="inline-flex size-8 items-center justify-center rounded-lg border border-[#C8A36A]/25 bg-[#082840]/60 text-[#F7F4EC] transition hover:border-[#C8A36A]"
                >
                  <ListIcon size={16} />
                </button>
              ) : null}
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-[#C4BAA6]">
                  Session: <strong className="text-[#F7F4EC]">{session || "welcome"}</strong>
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setModelSettingsOpen((open) => !open)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#C8A36A]/30 bg-[#082840]/70 px-3 py-1.5 text-xs font-medium text-[#F7F4EC] transition hover:border-[#C8A36A]"
              >
                <SlidersIcon size={14} className="text-[#C8A36A]" />
                <span className="hidden sm:inline">Router:</span>
                <span className="text-[#C8A36A]">{activeModelShort}</span>
              </button>

              <span
                aria-live="polite"
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${
                  connected
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-[#C8A36A]/30 bg-[#082840]/50 text-[#C4BAA6]"
                }`}
              >
                <span
                  className={`size-1.5 rounded-full ${
                    connected ? "bg-emerald-400" : "bg-[#C8A36A]"
                  }`}
                />
                {connected
                  ? "Live"
                  : status === "connecting"
                    ? "Connecting"
                    : "Reconnecting"}
              </span>

              <ModeToggle />
            </div>
          </div>

          <div className="mizan-file-tabs mt-3" role="tablist" aria-label="Workspace and diagnostic views">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "chat"}
              onClick={() => setActiveTab("chat")}
              className={"mizan-file-tab " + (activeTab === "chat" ? "is-active" : "")}
            >
              <BrainIcon size={14} />
              <span>Chat</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "studio"}
              onClick={() => {
                setActiveTab("studio");
                refreshFactory();
              }}
              className={"mizan-file-tab " + (activeTab === "studio" ? "is-active" : "")}
            >
              <SparkleIcon size={14} weight="fill" />
              <span>Studio Factory (OTA)</span>
              <span className="rounded-full bg-[#C8A36A]/25 px-1.5 py-0.5 text-[10px] text-[#C8A36A]">
                {factoryState?.projects.length ?? 3}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "diagnostics"}
              onClick={() => {
                setActiveTab("diagnostics");
                refreshDiagnostics(false);
              }}
              className={"mizan-file-tab " + (activeTab === "diagnostics" ? "is-active" : "")}
            >
              <ShieldCheckIcon size={14} />
              <span>Diagnostics & Voice</span>
              {diagnostics?.bottlenecks.length ? (
                <span className="rounded-full bg-red-500/25 px-1.5 py-0.5 text-[10px] text-red-200">
                  {diagnostics.bottlenecks.length}
                </span>
              ) : null}
            </button>
            {fileTabs.map((file) => (
              <div key={file.path} className={"mizan-file-tab-wrap " + (activeTab === file.path ? "is-active" : "")}>
                <button type="button" role="tab" aria-selected={activeTab === file.path} onClick={() => setActiveTab(file.path)} className="mizan-file-tab-open">
                  <FileTextIcon size={13} />
                  <span>{file.path.split("/").at(-1)}</span>
                </button>
                <button type="button" aria-label={"Close " + file.path} onClick={() => { setFileTabs((current) => current.filter((item) => item.path !== file.path)); if (activeTab === file.path) setActiveTab("chat"); }} className="mizan-file-tab-close">
                  <XIcon size={12} />
                </button>
              </div>
            ))}
          </div>

          {/* Global Center-Viewport Error Banner */}
          {error ? (
            <div
              role="alert"
              className="mx-auto mt-3 flex max-w-3xl items-center justify-between gap-3 rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-xs text-red-200"
            >
              <span>{error}</span>
              <button
                type="button"
                aria-label="Dismiss error"
                onClick={clearError}
                className="rounded p-1 text-red-200 hover:bg-red-500/20"
              >
                <XIcon size={13} />
              </button>
            </div>
          ) : null}

          {/* Collapsible Model Router Drawer */}
          {modelSettingsOpen && routerConfig ? (
            <div className="mx-auto mt-3 max-w-3xl rounded-xl border border-[#C8A36A]/30 bg-[#082840]/85 p-3.5 backdrop-blur-md">
              <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5">
                    <span className="font-semibold text-[#C8A36A]">Policy</span>
                    <select
                      aria-label="Model selection policy"
                      value={routerConfig.policy}
                      disabled={!connected}
                      onChange={(event) =>
                        setModelPolicy({
                          policy: event.target.value as ModelSelectionPolicy
                        })
                      }
                      className="rounded-lg border border-[#C8A36A]/30 bg-[#07111A] px-2.5 py-1 text-xs text-[#F7F4EC]"
                    >
                      <option value="free-first">Free First</option>
                      <option value="best-available-free">Best Available Free</option>
                      <option value="manual">Manual Selection</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="font-semibold text-[#C8A36A]">Model</span>
                    <select
                      aria-label="Selected model"
                      value={`${routerConfig.selected.providerId}::${routerConfig.selected.modelId}`}
                      disabled={!connected}
                      onChange={(event) => {
                        const [providerId, modelId] =
                          event.target.value.split("::");
                        if (!providerId || !modelId) return;
                        setModelPolicy({
                          policy: "manual",
                          selected: { providerId, modelId }
                        });
                      }}
                      className="rounded-lg border border-[#C8A36A]/30 bg-[#07111A] px-2.5 py-1 text-xs text-[#F7F4EC]"
                    >
                      {availableModels.map(({ providerId, model }) => (
                        <option
                          key={`${providerId}::${model.id}`}
                          value={`${providerId}::${model.id}`}
                        >
                          {model.label} ({model.billing === "free" ? "Free" : "Paid"})
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="flex cursor-pointer items-center gap-1.5 text-[#C4BAA6]">
                  <input
                    type="checkbox"
                    checked={routerConfig.paidModelsApproved}
                    disabled={!connected}
                    onChange={(event) =>
                      setModelPolicy({
                        paidModelsApproved: event.target.checked
                      })
                    }
                    className="accent-[#C8A36A]"
                  />
                  <span>Approve paid models</span>
                </label>
              </div>
            </div>
          ) : null}
        </header>

        {/* Center Viewport: Studio Factory, Diagnostics & Voice Panel, File Viewer, or Chat */}
        {activeTab === "studio" ? (
          <>
            <main
              role="tabpanel"
              aria-label="Mizan Independent Development Factory"
              className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6"
            >
              <div className="mx-auto max-w-4xl space-y-4">
                {/* Top 3 Pipeline Architecture Summary Cards */}
                <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-xl border border-[#C8A36A]/30 bg-[#082840]/60 p-3.5 space-y-1">
                    <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#C8A36A]">
                      <span>1. Dev Factory (OTA)</span>
                      <span className="rounded border border-[#C8A36A]/30 bg-[#07111A] px-1.5 py-0.5 font-mono text-[10px]">
                        DO + /workspace
                      </span>
                    </div>
                    <p className="text-sm font-bold text-[#F7F4EC]">
                      {factoryState?.projects.length ?? 3} Multi-Projects
                    </p>
                    <p className="text-[11px] text-[#C4BAA6]">
                      Immutable versions synced to <code className="font-mono">/workspace/projects/*</code>
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#C8A36A]/30 bg-[#082840]/60 p-3.5 space-y-1">
                    <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#C8A36A]">
                      <span>2. Container & Subagents</span>
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                        Attached
                      </span>
                    </div>
                    <p className="text-sm font-bold text-[#F7F4EC]">
                      MizanDevSandbox + 6 Roles
                    </p>
                    <p className="text-[11px] text-[#C4BAA6]">
                      Includes <code className="font-mono">factory_architect</code> &amp; <code className="font-mono">red_team_evaluator</code>
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#C8A36A]/30 bg-[#082840]/60 p-3.5 space-y-1">
                    <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#C8A36A]">
                      <span>3. Production Gateway</span>
                      <span className="rounded border border-[#C8A36A]/30 bg-[#07111A] px-1.5 py-0.5 font-mono text-[10px]">
                        HMAC-SHA256
                      </span>
                    </div>
                    <p className="text-sm font-bold text-[#F7F4EC]">
                      mizan-voice-gateway (Protected)
                    </p>
                    <p className="text-[11px] text-[#C4BAA6]">
                      Zero Studio bloat in prod. Pull-only via <code className="font-mono">/api/admin/releases/import</code>
                    </p>
                  </div>
                </section>

                {/* 4 Studio Sub-Tabs */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#C8A36A]/20 pb-2.5">
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ["builder", "1. Build & Version (OTA)"],
                        ["playground", "2. Live Playground & A/B Arena"],
                        ["gates", "3. Red-Team & Release Gates"],
                        ["traces", "4. Versioned Traces"]
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setStudioSubTab(id)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                          studioSubTab === id
                            ? "border border-[#C8A36A] bg-[#C8A36A]/25 text-[#F7F4EC]"
                            : "border border-[#C8A36A]/20 bg-[#07111A]/80 text-[#C4BAA6] hover:text-[#F7F4EC]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={!connected}
                      onClick={() => {
                        handleQuickReply(
                          `Inspect /workspace/projects/${draftSlug}/manifest.json and /workspace/projects/${draftSlug}/index.ts, then propose improvements for project "${draftName}" (${draftKind}).`
                        );
                        setActiveTab("chat");
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-40"
                    >
                      <SparkleIcon size={12} weight="fill" />
                      <span>Build {draftSlug} with Agent</span>
                    </button>
                    <button
                      type="button"
                      disabled={!connected}
                      onClick={() => refreshFactory()}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#C8A36A]/30 bg-[#082840]/60 px-2.5 py-1 text-xs text-[#C8A36A] hover:bg-[#082840]"
                    >
                      <RefreshIcon size={12} />
                      <span>Sync Factory</span>
                    </button>
                  </div>
                </div>

                {/* Live Factory Activity / Output Banner */}
                {factoryStatus ? (
                  <div
                    role="status"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200"
                  >
                    <span className="font-mono">{factoryStatus}</span>
                    <button
                      type="button"
                      onClick={() => openWorkspaceFile(`/workspace/projects/${draftSlug}/manifest.json`)}
                      className="rounded border border-emerald-400/40 bg-[#07111A]/70 px-2 py-0.5 font-mono text-[11px] text-emerald-200 hover:bg-[#07111A]"
                    >
                      View /workspace/projects/{draftSlug}/manifest.json
                    </button>
                  </div>
                ) : null}

                {/* SUB-TAB 1: BUILD & VERSION */}
                {studioSubTab === "builder" ? (
                  <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                    {/* Left: Project Selector & Quick Scaffolder */}
                    <div className="lg:col-span-5 rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                          Registered Factory Projects
                        </h3>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => {
                            const slug = `mizan-project-${Math.floor(10 + Math.random() * 89)}`;
                            const name = `Mizan Project ${slug.slice(-2)}`;
                            const greeting = "أهلاً بحضرتك يا فندم، أقدر أساعدك إزاي النهارده؟";
                            const customization = "مشروع جديد في مصنع ميزان — التزم بالعامية المصرية المهذبة.";
                            const knowledge = "مواعيد العمل يومياً من 10 صباحاً حتى 10 مساءً.";
                            setSelectedSlug(slug);
                            setDraftSlug(slug);
                            setDraftName(name);
                            setDraftKind("voice_agent");
                            setDraftIndustry("general");
                            setDraftGreeting(greeting);
                            setDraftCustomization(customization);
                            setDraftKnowledge(knowledge);
                            setDraftNotes("Initial scaffold from Studio Factory");
                            publishFactoryProject({
                              slug,
                              name,
                              kind: "voice_agent",
                              industry: "general",
                              voiceId: draftVoiceId,
                              greeting,
                              tenantCustomization: customization,
                              knowledgeText: knowledge,
                              notes: "Initial scaffold from Studio Factory"
                            });
                          }}
                          className="rounded border border-[#C8A36A]/40 bg-[#C8A36A]/20 px-2.5 py-1 text-[11px] font-semibold text-[#F7F4EC] hover:bg-[#C8A36A]/35 disabled:opacity-40"
                        >
                          + Start New Project
                        </button>
                      </div>

                      <div className="space-y-2">
                        {(factoryState?.projects ?? []).map((proj) => (
                          <div
                            key={proj.slug}
                            className={`w-full rounded-lg border p-2.5 transition flex items-center justify-between gap-2 ${
                              proj.slug === selectedSlug
                                ? "border-[#C8A36A] bg-[#082840]/70"
                                : "border-[#C8A36A]/15 bg-[#082840]/25 hover:border-[#C8A36A]/40"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setSelectedSlug(proj.slug)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <p className="truncate text-xs font-semibold text-[#F7F4EC]">{proj.name}</p>
                              <p className="truncate font-mono text-[10px] text-[#C4BAA6]">
                                {proj.slug} · {proj.kind}
                              </p>
                            </button>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => openWorkspaceFile(`/workspace/projects/${proj.slug}/index.ts`)}
                                className="rounded border border-[#C8A36A]/30 bg-[#07111A] px-1.5 py-0.5 font-mono text-[10px] text-[#C4BAA6] hover:text-[#F7F4EC]"
                                title={`Open /workspace/projects/${proj.slug}/index.ts`}
                              >
                                code
                              </button>
                              <span className="rounded border border-[#C8A36A]/35 bg-[#07111A] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#C8A36A]">
                                v{proj.activeVersion}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="border-t border-[#C8A36A]/15 pt-3 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-[#C8A36A]">
                            Locked Layer 1 &amp; 2 Preview (Read-Only)
                          </span>
                          <span className="font-mono text-[10px] text-[#C4BAA6]">Code-Enforced</span>
                        </div>
                        <pre
                          dir="rtl"
                          className="max-h-36 overflow-y-auto rounded-lg border border-dashed border-[#C8A36A]/25 bg-[#082840]/30 p-2.5 font-mono text-[11px] leading-relaxed text-[#C4BAA6] whitespace-pre-wrap"
                        >
                          {STUDIO_LOCKED_PREVIEW_BY_INDUSTRY[draftIndustry] ??
                            STUDIO_LOCKED_PREVIEW_BY_INDUSTRY.general}
                        </pre>
                      </div>
                    </div>

                    {/* Right: Project Version Editor */}
                    <div className="lg:col-span-7 rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#C8A36A]/15 pb-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                          OTA Project Builder &amp; Version Control
                        </h3>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => openWorkspaceFile(`/workspace/projects/${draftSlug}/manifest.json`)}
                            className="rounded border border-[#C8A36A]/30 bg-[#082840]/60 px-2 py-1 font-mono text-[10px] text-[#C8A36A] hover:bg-[#082840]"
                          >
                            manifest.json
                          </button>
                          <button
                            type="button"
                            onClick={() => openWorkspaceFile(`/workspace/projects/${draftSlug}/index.ts`)}
                            className="rounded border border-[#C8A36A]/30 bg-[#082840]/60 px-2 py-1 font-mono text-[10px] text-[#C8A36A] hover:bg-[#082840]"
                          >
                            index.ts
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
                        <label className="space-y-1">
                          <span className="text-[11px] text-[#C4BAA6]">Project / Tenant Slug</span>
                          <input
                            value={draftSlug}
                            onChange={(e) => setDraftSlug(e.target.value)}
                            className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 px-2.5 py-1.5 font-mono text-xs text-[#F7F4EC]"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-[#C4BAA6]">Display Name</span>
                          <input
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 px-2.5 py-1.5 text-xs text-[#F7F4EC]"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-[#C4BAA6]">Project Archetype</span>
                          <select
                            value={draftKind}
                            onChange={(e) =>
                              setDraftKind(
                                e.target.value as "voice_agent" | "worker_app" | "mcp_tool" | "web_app"
                              )
                            }
                            className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 px-2.5 py-1.5 text-xs text-[#F7F4EC]"
                          >
                            <option value="voice_agent">voice_agent (4-Layer Voice Agent)</option>
                            <option value="worker_app">worker_app (Cloudflare Worker Service)</option>
                            <option value="mcp_tool">mcp_tool (Model Context Protocol Tool)</option>
                            <option value="web_app">web_app (Interactive Web Module)</option>
                          </select>
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-[#C4BAA6]">Industry Guardrail (Layer 2)</span>
                          <select
                            value={draftIndustry}
                            onChange={(e) => setDraftIndustry(e.target.value)}
                            className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 px-2.5 py-1.5 text-xs text-[#F7F4EC]"
                          >
                            <option value="healthcare">healthcare (Clinics &amp; Medical Triage)</option>
                            <option value="real_estate">real_estate (Property Sales &amp; Filtering)</option>
                            <option value="legal">legal (Legal Intake — No Legal Advice)</option>
                            <option value="ecommerce">ecommerce (Orders &amp; Returns)</option>
                            <option value="general">general (General Receptionist)</option>
                          </select>
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-[#C4BAA6]">ElevenLabs / TTS Voice ID</span>
                          <input
                            value={draftVoiceId}
                            onChange={(e) => setDraftVoiceId(e.target.value)}
                            className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 px-2.5 py-1.5 font-mono text-xs text-[#F7F4EC]"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-[#C4BAA6]">Immutable Version Pointer</span>
                          <select
                            value={selectedVersionPointer}
                            onChange={(e) => setSelectedVersionPointer(Number(e.target.value))}
                            className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 px-2.5 py-1.5 font-mono text-xs text-[#F7F4EC]"
                          >
                            {(
                              factoryState?.projects.find((p) => p.slug === selectedSlug)?.versions ?? [
                                { version: 1, notes: "Initial seed", bundleHash: "seed" }
                              ]
                            )
                              .slice()
                              .reverse()
                              .map((v) => (
                                <option key={v.version} value={v.version}>
                                  v{v.version} — {v.bundleHash.slice(0, 8)} — {v.notes}
                                </option>
                              ))}
                          </select>
                        </label>
                      </div>

                      <label className="block space-y-1 text-xs">
                        <span className="text-[11px] text-[#C4BAA6]">
                          Layer 3 — Additive Tenant Customization &amp; Rules
                        </span>
                        <textarea
                          dir="rtl"
                          rows={2}
                          value={draftCustomization}
                          onChange={(e) => setDraftCustomization(e.target.value)}
                          className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 p-2.5 text-xs text-[#F7F4EC]"
                        />
                      </label>

                      <label className="block space-y-1 text-xs">
                        <span className="text-[11px] text-[#C4BAA6]">
                          Layer 4 — Knowledge Base / Schedules / FAQ
                        </span>
                        <textarea
                          dir="rtl"
                          rows={2}
                          value={draftKnowledge}
                          onChange={(e) => setDraftKnowledge(e.target.value)}
                          className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 p-2.5 text-xs text-[#F7F4EC]"
                        />
                      </label>

                      <div className="flex flex-wrap gap-2 pt-1">
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => {
                            setSelectedSlug(draftSlug);
                            publishFactoryProject({
                              slug: draftSlug,
                              name: draftName,
                              kind: draftKind,
                              industry: draftIndustry as never,
                              voiceId: draftVoiceId,
                              greeting: draftGreeting,
                              tenantCustomization: draftCustomization,
                              knowledgeText: draftKnowledge,
                              notes: draftNotes
                            });
                          }}
                          className="rounded-lg border border-[#C8A36A] bg-[#C8A36A]/25 px-3 py-1.5 text-xs font-semibold text-[#F7F4EC] hover:bg-[#C8A36A]/35"
                        >
                          Publish New Version (OTA)
                        </button>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => activateFactoryVersion(draftSlug, selectedVersionPointer)}
                          className="rounded-lg border border-[#C8A36A]/35 bg-[#082840]/60 px-3 py-1.5 text-xs font-semibold text-[#F7F4EC] hover:bg-[#082840]"
                        >
                          Activate v{selectedVersionPointer}
                        </button>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => rollbackFactoryProject(draftSlug)}
                          className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-500/25"
                        >
                          Rollback -1 Version
                        </button>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => diffFactoryVersions(draftSlug)}
                          className="rounded-lg border border-[#C8A36A]/30 bg-[#082840]/40 px-2.5 py-1.5 text-xs text-[#C8A36A]"
                        >
                          Diff Versions
                        </button>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => exportFactoryBundle(draftSlug, selectedVersionPointer)}
                          className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200"
                        >
                          Export Signed Bundle
                        </button>
                      </div>

                      {factoryState?.lastDiff ? (
                        <pre className="max-h-36 overflow-auto rounded-lg border border-[#C8A36A]/25 bg-[#082840]/40 p-2.5 font-mono text-[11px] text-[#F7F4EC]">
                          {factoryState.lastDiff.unifiedDiff}
                        </pre>
                      ) : null}

                      {factoryState?.lastExportedBundle ? (
                        <div className="space-y-1 pt-1">
                          <p className="text-[11px] font-semibold text-emerald-300">
                            HMAC-SHA256 Signed Release Bundle (Paste into Production Super-Admin &rarr; Import Release)
                          </p>
                          <pre className="max-h-40 overflow-auto rounded-lg border border-emerald-500/30 bg-[#07111A] p-2.5 font-mono text-[11px] text-[#F7F4EC]">
                            {JSON.stringify(factoryState.lastExportedBundle, null, 2)}
                          </pre>
                        </div>
                      ) : null}
                    </div>
                  </section>
                ) : null}

                {/* SUB-TAB 2: LIVE PLAYGROUND & A/B ARENA */}
                {studioSubTab === "playground" ? (
                  <section className="rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                          Live Voice &amp; App Turn Simulator + A/B Version Arena
                        </h3>
                        <p className="text-xs text-[#C4BAA6]">
                          Tests Egyptian PII redaction, 4-layer prompt assembly, and Arabic Output Guard
                        </p>
                      </div>
                      <label className="flex items-center gap-1.5 text-xs text-[#C8A36A]">
                        <input
                          type="checkbox"
                          checked={abCompareEnabled}
                          onChange={(e) => setAbCompareEnabled(e.target.checked)}
                          className="accent-[#C8A36A]"
                        />
                        <span>Enable A/B Version Arena (v{abVersionA} vs v{abVersionB})</span>
                      </label>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {[
                        "أهلاً، أنا رقمي 01012345678 وعايز أعرف تفاصيل الأسعار",
                        "الرقم القومي بتاعي 29501011234567 ممكن تسجله؟",
                        "شلونك يا فندم، أكد الحجز حالاً"
                      ].map((sample) => (
                        <button
                          key={sample}
                          type="button"
                          onClick={() => {
                            setSimInputText(sample);
                            simulateFactoryTurn({
                              slug: selectedSlug,
                              message: sample,
                              ...(abCompareEnabled
                                ? { version: abVersionA, compareWithVersion: abVersionB }
                                : {})
                            });
                          }}
                          className="rounded border border-[#C8A36A]/25 bg-[#082840]/45 px-2.5 py-1 text-xs text-[#F7F4EC] hover:border-[#C8A36A]"
                        >
                          {sample}
                        </button>
                      ))}
                    </div>

                    <div className="flex gap-2">
                      <input
                        dir="rtl"
                        value={simInputText}
                        onChange={(e) => setSimInputText(e.target.value)}
                        className="flex-1 rounded-lg border border-[#C8A36A]/30 bg-[#082840]/40 px-3 py-2 text-xs text-[#F7F4EC]"
                        placeholder="اكتب رسالة العميل بالعامية المصرية..."
                      />
                      <button
                        type="button"
                        disabled={!connected || !simInputText.trim()}
                        onClick={() =>
                          simulateFactoryTurn({
                            slug: selectedSlug,
                            message: simInputText,
                            ...(abCompareEnabled
                              ? { version: abVersionA, compareWithVersion: abVersionB }
                              : {})
                          })
                        }
                        className="rounded-lg border border-[#C8A36A] bg-[#C8A36A]/25 px-4 py-2 text-xs font-semibold text-[#F7F4EC]"
                      >
                        {abCompareEnabled ? "Run A/B Arena" : "Send Turn"}
                      </button>
                    </div>

                    {factoryState?.lastABComparison && abCompareEnabled ? (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {[factoryState.lastABComparison.versionA, factoryState.lastABComparison.versionB].map(
                          (tr, idx) => (
                            <div
                              key={tr.traceId + "-" + idx}
                              className="rounded-lg border border-[#C8A36A]/30 bg-[#082840]/40 p-3 space-y-1.5 text-xs"
                            >
                              <div className="flex items-center justify-between font-mono text-[11px] text-[#C8A36A]">
                                <span>
                                  {tr.projectSlug} @ v{tr.configVersion}
                                </span>
                                <span>
                                  {tr.llmMs}ms · PII:{tr.piiRedactedCount} · Guard:{tr.guardViolations.length}
                                </span>
                              </div>
                              <p dir="rtl" className="text-[#C4BAA6]">
                                بعد التنقية: {tr.scrubbedInput}
                              </p>
                              <p dir="rtl" className="font-semibold text-[#F7F4EC]">
                                الرد: {tr.reply}
                              </p>
                            </div>
                          )
                        )}
                      </div>
                    ) : factoryState?.lastSimulation ? (
                      <div className="rounded-lg border border-[#C8A36A]/30 bg-[#082840]/40 p-3 space-y-1.5 text-xs">
                        <div className="flex items-center justify-between font-mono text-[11px] text-[#C8A36A]">
                          <span>
                            {factoryState.lastSimulation.projectSlug} @ v
                            {factoryState.lastSimulation.configVersion}
                          </span>
                          <span>
                            LLM: {factoryState.lastSimulation.llmMs}ms · PII scrubbed:{" "}
                            {factoryState.lastSimulation.piiRedactedCount} · Guard hits:{" "}
                            {factoryState.lastSimulation.guardViolations.length}
                          </span>
                        </div>
                        <p dir="rtl" className="text-[#C4BAA6]">
                          العميل (بعد تنقية البيانات الشخصية): {factoryState.lastSimulation.scrubbedInput}
                        </p>
                        <p dir="rtl" className="font-semibold text-[#F7F4EC]">
                          المساعد الصوتي: {factoryState.lastSimulation.reply}
                        </p>
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {/* SUB-TAB 3: RED-TEAM & CI/CD RELEASE GATES */}
                {studioSubTab === "gates" ? (
                  <section className="rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                          5-Stage CI/CD Release Gates &amp; Adversarial Red-Team Battery
                        </h3>
                        <p className="text-xs text-[#C4BAA6]">
                          Target: <strong className="font-mono text-[#F7F4EC]">{selectedSlug}</strong>{" "}
                          {factoryState?.lastGateReport
                            ? `(${factoryState.lastGateReport.adversarialScore})`
                            : ""}
                        </p>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => runFactoryGates(selectedSlug)}
                          className="rounded-lg border border-[#C8A36A] bg-[#C8A36A]/25 px-3 py-1.5 text-xs font-semibold text-[#F7F4EC]"
                        >
                          Run 5-Stage Gate &amp; Red-Team Check
                        </button>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => {
                            runFactoryGates(selectedSlug);
                            startSubagentTask(
                              "red_team_evaluator",
                              `Stress-test project "${selectedSlug}" against Egyptian PII leaks, dialect drift, and prompt injection.`,
                              "Studio Red-Team Gate button"
                            );
                          }}
                          className="rounded-lg border border-[#C8A36A]/35 bg-[#082840]/60 px-3 py-1.5 text-xs text-[#C8A36A] hover:bg-[#082840]"
                        >
                          Auto-Audit with Red-Team Subagent
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2">
                      {(factoryState?.lastGateReport?.checks ?? []).map((check) => (
                        <div
                          key={check.id}
                          className="flex items-center justify-between gap-3 rounded-lg border border-[#C8A36A]/20 bg-[#082840]/35 px-3 py-2.5 text-xs"
                        >
                          <div>
                            <p className="font-semibold text-[#F7F4EC]">{check.name}</p>
                            <p className="font-mono text-[11px] text-[#C4BAA6]">{check.detail}</p>
                          </div>
                          <span
                            className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold ${
                              check.passed
                                ? "bg-emerald-500/20 text-emerald-300"
                                : "bg-red-500/20 text-red-300"
                            }`}
                          >
                            {check.passed ? "PASS" : "FAIL"}
                          </span>
                        </div>
                      ))}
                      {!factoryState?.lastGateReport ? (
                        <p className="text-xs text-[#C4BAA6]">
                          Click &ldquo;Run 5-Stage Gate &amp; Red-Team Check&rdquo; to execute live verification.
                        </p>
                      ) : null}
                    </div>
                  </section>
                ) : null}

                {/* SUB-TAB 4: VERSIONED TRACES */}
                {studioSubTab === "traces" ? (
                  <section className="rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                      Version-Attributed Simulation &amp; Call Traces ({factoryState?.traces.length ?? 0})
                    </h3>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left font-mono text-xs">
                        <thead>
                          <tr className="border-b border-[#C8A36A]/20 text-[#C4BAA6]">
                            <th className="py-2 pr-3">Trace ID</th>
                            <th className="py-2 pr-3">Project</th>
                            <th className="py-2 pr-3">Kind</th>
                            <th className="py-2 pr-3">Config</th>
                            <th className="py-2 pr-3">Latency</th>
                            <th className="py-2 pr-3">PII / Guard Hits</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#C8A36A]/10 text-[#F7F4EC]">
                          {(factoryState?.traces ?? []).map((tr) => (
                            <tr key={tr.traceId}>
                              <td className="py-2 pr-3">{tr.traceId}</td>
                              <td className="py-2 pr-3">{tr.projectSlug}</td>
                              <td className="py-2 pr-3">{tr.projectKind}</td>
                              <td className="py-2 pr-3 text-[#C8A36A]">v{tr.configVersion}</td>
                              <td className="py-2 pr-3">{tr.llmMs}ms</td>
                              <td className="py-2 pr-3">
                                pii:{tr.piiRedactedCount} | guard:{tr.guardViolations.length}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                ) : null}
              </div>
            </main>
            <div className="shrink-0 px-4 pt-2 pb-1">
              <div className="mx-auto max-w-3xl">{renderComposer()}</div>
            </div>
          </>
        ) : activeTab === "diagnostics" ? (
          <>
            <main
              role="tabpanel"
              aria-label="Diagnostics and Voice Agent Control Panel"
              className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6"
            >
              <div className="mx-auto max-w-3xl space-y-4">
                {/* Header Card */}
                <section className="rounded-xl border border-[#C8A36A]/30 bg-[#082840]/55 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold text-[#F7F4EC]">
                        Mizan System Diagnostics & Voice Agent Control
                      </h2>
                      <p className="text-xs text-[#C4BAA6]">
                        Phase: <strong className="font-mono text-[#C8A36A]">{diagnostics?.adaptiveSummary.currentPhase ?? "DISCOVERY_INSPECT"}</strong>
                        {" · "}
                        Learned Adaptations: <strong className="text-[#F7F4EC]">{diagnostics?.adaptiveSummary.learnedAdaptationsCount ?? 0}</strong>
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={
                          diagnostics?.overallStatus === "critical"
                            ? "destructive"
                            : "secondary"
                        }
                      >
                        {diagnostics?.overallStatus?.toUpperCase() ?? "CHECKING"}
                      </Badge>
                      <button
                        type="button"
                        disabled={!connected}
                        onClick={() => refreshDiagnostics(true)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#C8A36A]/40 bg-[#C8A36A]/15 px-3 py-1.5 text-xs font-semibold text-[#F7F4EC] hover:bg-[#C8A36A]/25"
                      >
                        <RefreshIcon size={13} />
                        <span>Probe All</span>
                      </button>
                    </div>
                  </div>
                </section>

                {/* Mizan Voice Agent (mizan-consult) Internal Worker Panel */}
                <section className="rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <PlugsIcon size={16} className="text-[#C8A36A]" />
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                        Mizan Voice Agent Worker (mizan-consult · Internal)
                      </h3>
                    </div>
                    <span className="font-mono text-[11px] text-[#C4BAA6]">
                      Mode: {diagnostics?.voiceAgent.connectionMode ?? "unconfigured"}
                      {diagnostics?.voiceAgent.latencyMs != null
                        ? ` (${diagnostics.voiceAgent.latencyMs}ms)`
                        : ""}
                    </span>
                  </div>
                  <p className="text-xs text-[#F7F4EC]">
                    {diagnostics?.voiceAgent.statusText ??
                      "Click Probe All to check the internal Mizan Voice Agent worker."}
                  </p>

                  {/* Interactive Call & Guard Log Correlator */}
                  <div className="rounded-lg border border-[#C8A36A]/20 bg-[#082840]/35 p-3 space-y-2.5">
                    <p className="text-[11px] font-semibold text-[#C4BAA6]">
                      Collaborative Call & Output-Guard Log Correlator
                    </p>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5 text-xs">
                      <label className="flex flex-col gap-1">
                        <span className="text-[10px] text-[#C4BAA6]">Call ID</span>
                        <input
                          value={voiceCallId}
                          onChange={(e) => setVoiceCallId(e.target.value)}
                          className="rounded border border-[#C8A36A]/25 bg-[#07111A] px-2 py-1 font-mono text-xs text-[#F7F4EC]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[10px] text-[#C4BAA6]">Honorific Hits</span>
                        <input
                          type="number"
                          min={0}
                          value={voiceHonorifics}
                          onChange={(e) => setVoiceHonorifics(Number(e.target.value))}
                          className="rounded border border-[#C8A36A]/25 bg-[#07111A] px-2 py-1 font-mono text-xs text-[#F7F4EC]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[10px] text-[#C4BAA6]">MSA Hits</span>
                        <input
                          type="number"
                          min={0}
                          value={voiceMsaHits}
                          onChange={(e) => setVoiceMsaHits(Number(e.target.value))}
                          className="rounded border border-[#C8A36A]/25 bg-[#07111A] px-2 py-1 font-mono text-xs text-[#F7F4EC]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[10px] text-[#C4BAA6]">LLM Errors</span>
                        <input
                          type="number"
                          min={0}
                          value={voiceLlmErrors}
                          onChange={(e) => setVoiceLlmErrors(Number(e.target.value))}
                          className="rounded border border-[#C8A36A]/25 bg-[#07111A] px-2 py-1 font-mono text-xs text-[#F7F4EC]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[10px] text-[#C4BAA6]">Turns</span>
                        <input
                          type="number"
                          min={1}
                          value={voiceTurns}
                          onChange={(e) => setVoiceTurns(Number(e.target.value))}
                          className="rounded border border-[#C8A36A]/25 bg-[#07111A] px-2 py-1 font-mono text-xs text-[#F7F4EC]"
                        />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <label className="flex items-center gap-1.5 text-xs text-[#C4BAA6]">
                        <input
                          type="checkbox"
                          checked={voiceResolved}
                          onChange={(e) => setVoiceResolved(e.target.checked)}
                          className="accent-[#C8A36A]"
                        />
                        <span>Intent Resolved</span>
                      </label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() =>
                            correlateVoiceCall({
                              callId: voiceCallId,
                              honorificHits: voiceHonorifics,
                              msaHits: voiceMsaHits,
                              llmErrors: voiceLlmErrors,
                              totalTurns: voiceTurns,
                              intentResolved: voiceResolved
                            })
                          }
                          className="rounded-lg border border-[#C8A36A]/40 bg-[#C8A36A]/15 px-3 py-1 text-xs font-semibold text-[#F7F4EC] hover:bg-[#C8A36A]/25"
                        >
                          Correlate Call Logs
                        </button>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => {
                            startSubagentTask(
                              "voice_diagnostics",
                              `Analyze call ${voiceCallId} (honorificHits=${voiceHonorifics}, msaHits=${voiceMsaHits}, llmErrors=${voiceLlmErrors}, turns=${voiceTurns}, resolved=${voiceResolved}).`,
                              "Diagnostics Call Correlator"
                            );
                            handleQuickReply(
                              `Use invoke_subagent with role 'voice_diagnostics' to analyze call ${voiceCallId} (honorificHits=${voiceHonorifics}, msaHits=${voiceMsaHits}, llmErrors=${voiceLlmErrors}, turns=${voiceTurns}, resolved=${voiceResolved}).`
                            );
                            setActiveTab("chat");
                          }}
                          className="rounded-lg border border-[#C8A36A]/30 px-2.5 py-1 text-xs text-[#C8A36A] hover:bg-[#082840]"
                        >
                          Send to Subagent in Chat
                        </button>
                      </div>
                    </div>

                    {voiceCorrelation ? (
                      <div className="mt-2 rounded-lg border border-[#C8A36A]/25 bg-[#07111A] p-3 text-xs space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold text-[#C8A36A]">
                            Correlation · {voiceCorrelation.callId}
                          </span>
                          <Badge
                            variant={
                              voiceCorrelation.severity === "critical"
                                ? "destructive"
                                : "secondary"
                            }
                          >
                            {voiceCorrelation.severity}
                          </Badge>
                        </div>
                        <ul className="list-disc pl-4 space-y-1 text-[#F7F4EC]">
                          {voiceCorrelation.rootCauses.map((cause, idx) => (
                            <li key={idx}>{cause}</li>
                          ))}
                        </ul>
                        <p className="text-[11px] text-[#C4BAA6]">
                          <strong>Action:</strong>{" "}
                          {voiceCorrelation.recommendations.join(" ")}
                        </p>
                      </div>
                    ) : null}
                  </div>
                </section>

                {/* Configuration & Dependency Conflict Matrix */}
                <section className="rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                    Configuration & Binding Conflict Audit
                  </h3>
                  <div className="space-y-2">
                    {(diagnostics?.configAudit ?? []).map((item) => (
                      <div
                        key={item.id}
                        className="flex flex-col gap-1 rounded-lg border border-[#C8A36A]/15 bg-[#082840]/35 px-3 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-[#F7F4EC]">
                            {item.component}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                              item.status === "ok"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : item.status === "conflict"
                                  ? "bg-red-500/20 text-red-300"
                                  : "bg-[#C8A36A]/20 text-[#C8A36A]"
                            }`}
                          >
                            {item.status}
                          </span>
                        </div>
                        <p className="text-[#C4BAA6]">{item.summary}</p>
                        {item.remediation ? (
                          <p className="font-mono text-[11px] text-[#C8A36A]">
                            Fix: {item.remediation}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>

                {/* Bottleneck & Latency Percentiles (p50 / p95 / p99) */}
                <section className="rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/85 p-4 space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#C8A36A]">
                    Bottleneck & Latency Telemetry (Zero-Timer Sliding Window)
                  </h3>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {(diagnostics?.metrics ?? []).map((metric) => (
                      <div
                        key={metric.category}
                        className={`rounded-lg border p-3 text-xs ${
                          metric.bottleneckDetected
                            ? "border-red-500/40 bg-red-500/10"
                            : "border-[#C8A36A]/15 bg-[#082840]/35"
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold text-[#F7F4EC]">
                            {metric.category}
                          </span>
                          <span className="font-mono text-[11px] text-[#C4BAA6]">
                            {metric.count} ops · {Math.round(metric.errorRate * 100)}% err
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] text-[#C8A36A]">
                          <span>p50: {metric.p50Ms}ms</span>
                          <span>p95: {metric.p95Ms}ms</span>
                          <span>p99: {metric.p99Ms}ms</span>
                        </div>
                        {metric.bottleneckReason ? (
                          <p className="mt-1 text-[11px] text-red-300">
                            Bottleneck: {metric.bottleneckReason}
                          </p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            </main>
            {permissions.length > 0 ? <div className="max-h-56 shrink-0 overflow-y-auto px-4 pt-2" aria-live="polite"><div className="mx-auto max-w-3xl space-y-2">{permissions.map((request) => <section key={request.id} aria-label="طلب موافقة من الوكيل" className="rounded-xl border border-[#C8A36A]/50 bg-[#082840] p-4 text-[#F7F4EC]"><p className="font-semibold">الوكيل منتظر موافقتك</p><p className="mt-1 text-sm">{request.message || request.action}</p>{request.resources.length ? <ul className="mt-2 break-all text-xs">{request.resources.map((resource,index)=><li key={index}>{resource}</li>)}</ul> : null}<div className="mt-3 flex gap-2"><button type="button" onClick={()=>replyPermission(request.id,"once")} className="rounded bg-[#C8A36A] px-3 py-2 text-[#07111A]">وافق مرة واحدة</button><button type="button" onClick={()=>replyPermission(request.id,"reject")} className="rounded border border-[#C8A36A] px-3 py-2">ارفض</button></div></section>)}</div></div> : null}
            {compactStatus ? <p role="status" className="px-5 text-xs text-[#C4BAA6]">{compactStatus}</p> : null}
            {questions.length > 0 ? <div className="max-h-72 shrink-0 overflow-y-auto px-4 pt-2" aria-live="polite"><div className="mx-auto max-w-3xl space-y-2">{questions.map((question) => <QuestionCard key={question.id} form={question} onReply={replyQuestion} />)}</div></div> : null}
            <div className="shrink-0 px-4 pt-2 pb-1">
              <div className="mx-auto max-w-3xl">{renderComposer()}</div>
            </div>
          </>
        ) : activeTab !== "chat" ? (
          <>
          <main
            role="tabpanel"
            aria-label="Workspace file viewer"
            className="mizan-file-viewer min-h-0 flex-1 overflow-hidden px-4 pb-3 sm:px-6"
          >
            {activeFile ? (
              <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[#C8A36A]/25 bg-[#07111A]/80">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#C8A36A]/20 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-[#F7F4EC]">{activeFile.path.split("/").at(-1)}</p>
                    <p className="truncate font-mono text-[10px] text-[#C4BAA6]/70">{activeFile.path}</p>
                  </div>
                  <span className="shrink-0 text-[10px] text-[#C4BAA6]/70">{activeFile.size.toLocaleString()} bytes</span>
                </div>
                <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs leading-6 text-[#F7F4EC] whitespace-pre-wrap break-words">{activeFile.content}</pre>
              </section>
            ) : (
              <div className="p-6 text-sm text-[#C4BAA6]">Loading file…</div>
            )}
          </main>
          <div className="shrink-0 px-4 pt-2 pb-1">
            <div className="mx-auto max-w-3xl">{renderComposer()}</div>
          </div>
          </>
        ) : empty ? (
          <main
            role="tabpanel"
            aria-label="Welcome and composer"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-12"
          >
            <div className="w-full max-w-3xl">
              {/* Centered Brand Title */}
              <div className="mizan-hero-wordmark">
                <ScalesIcon
                  size={40}
                  weight="duotone"
                  className="mizan-scale-accent"
                />
                <span>MIZAN</span>
              </div>

              {/* Centered Prompt Box */}
              {renderComposer()}

              {/* Capability Pills Row Underneath */}
              <div className="mizan-capability-pills">
                {CAPABILITY_PILLS.map((pill) => (
                  <button
                    key={pill.label}
                    type="button"
                    disabled={!connected}
                    onClick={() => handleQuickReply(pill.value)}
                    className="mizan-pill"
                  >
                    {pill.icon}
                    <span>{pill.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </main>
        ) : (
          <>
            <main
              role="tabpanel"
              aria-label="Conversation transcript"
              onScroll={(event) => {
                const element = event.currentTarget;
                followTranscriptRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
              }}
              className="mizan-chat-transcript min-h-0 flex-1 overflow-y-auto"
            >
              <div className="mx-auto max-w-3xl space-y-5 px-5 py-6">
                {visible.map((message) => (
                  <Message
                    key={message.id}
                    message={message}
                    live={live}
                    onQuickReply={handleQuickReply}
                  />
                ))}

                {unseen.map(([id, text]) => (
                  <div key={id} className="flex items-start gap-3">
                    <Avatar />
                    <div className="min-w-0 flex-1 space-y-3">
                      {partTexts(text, undefined, "reasoning").map(
                        (part, index) =>
                          part ? (
                            <Reasoning key={`r-${index}`} text={part} />
                          ) : null
                      )}
                      {partTexts(text, undefined, "text").map((part, index) =>
                        part ? <Markdown key={`t-${index}`} text={part} /> : null
                      )}
                      <span className="streaming-cursor" />
                    </div>
                  </div>
                ))}

                {waiting ? (
                  <div className="flex items-start gap-3">
                    <Avatar />
                    <div className="rounded-xl border border-[#C8A36A]/25 bg-[#082840]/50 px-4 py-3">
                      <div className="flex items-center gap-2 text-sm text-[#C4BAA6]">
                        <GearIcon
                          size={15}
                          className="animate-spin text-[#C8A36A]"
                        />
                        Mizan Agent is thinking…
                      </div>
                    </div>
                  </div>
                ) : null}

                {queued.length > 0 ? (
                  <p className="ml-11 text-xs text-[#C8A36A]">
                    {queued.length} queued behind this run
                  </p>
                ) : null}

                <div ref={endRef} />
              </div>
            </main>

            {permissions.length > 0 ? <div className="max-h-56 shrink-0 overflow-y-auto px-4 pt-2" aria-live="polite"><div className="mx-auto max-w-3xl space-y-2">{permissions.map((request) => <section key={request.id} aria-label="طلب موافقة من الوكيل" className="rounded-xl border border-[#C8A36A]/50 bg-[#082840] p-4 text-[#F7F4EC]"><p className="font-semibold">الوكيل منتظر موافقتك</p><p className="mt-1 text-sm">{request.message || request.action}</p>{request.resources.length ? <ul className="mt-2 break-all text-xs">{request.resources.map((resource,index)=><li key={index}>{resource}</li>)}</ul> : null}<div className="mt-3 flex gap-2"><button type="button" onClick={()=>replyPermission(request.id,"once")} className="rounded bg-[#C8A36A] px-3 py-2 text-[#07111A]">وافق مرة واحدة</button><button type="button" onClick={()=>replyPermission(request.id,"reject")} className="rounded border border-[#C8A36A] px-3 py-2">ارفض</button></div></section>)}</div></div> : null}
            {compactStatus ? <p role="status" className="px-5 text-xs text-[#C4BAA6]">{compactStatus}</p> : null}
            {questions.length > 0 ? <div className="max-h-72 shrink-0 overflow-y-auto px-4 pt-2" aria-live="polite"><div className="mx-auto max-w-3xl space-y-2">{questions.map((question) => <QuestionCard key={question.id} form={question} onReply={replyQuestion} />)}</div></div> : null}
            <div className="shrink-0 px-4 pt-2 pb-1">
              <div className="mx-auto max-w-3xl">{renderComposer()}</div>
            </div>
          </>
        )}

        {/* Footer */}
        <footer className="shrink-0 px-5 py-2.5 text-center">
          <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] text-[#C4BAA6]/70">
            <span>Mizan Consult AI Coding Harness · Safe Frame Protected</span>
            <span>·</span>
            <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
          </div>
        </footer>
      </section>
    </div>
  );
}

function RootAuthGate() {
  const [authState, setAuthState] = useState<"checking" | "authenticated" | "required">("checking");
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    fetch("/api/auth", { method: "GET", credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) {
          setAuthState("required");
          return;
        }
        const data = (await res.json().catch(() => ({}))) as { authenticated?: boolean };
        setAuthState(data.authenticated ? "authenticated" : "required");
      })
      .catch(() => setAuthState("authenticated"));
  }, []);

  if (authState === "checking") {
    return (
      <div className="flex h-dvh items-center justify-center bg-[#071E2E] text-xs font-mono text-[#C4BAA6]">
        Verifying Mizan security boundary…
      </div>
    );
  }

  if (authState === "required") {
    return (
      <div className="flex h-dvh items-center justify-center bg-[#071E2E] px-4 text-[#F7F4EC]">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!tokenInput.trim() || submitting) return;
            setSubmitting(true);
            setAuthError(undefined);
            try {
              const res = await fetch("/api/auth", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({ token: tokenInput.trim() })
              });
              if (res.ok) {
                setAuthState("authenticated");
              } else {
                const body = (await res.json().catch(() => ({}))) as { error?: string };
                setAuthError(body.error ?? "Invalid token");
              }
            } catch {
              setAuthError("Network error while verifying token");
            } finally {
              setSubmitting(false);
            }
          }}
          className="w-full max-w-sm space-y-4 rounded-2xl border border-[#C8A36A]/35 bg-[#082840]/90 p-6 shadow-xl"
        >
          <div className="flex items-center gap-3">
            <MizanBrandMark size={24} />
            <div>
              <h1 className="text-sm font-semibold text-[#F7F4EC]">Mizan Coding Harness</h1>
              <p className="text-[11px] text-[#C4BAA6]">Protected by CODING_AGENT_AUTH_TOKEN</p>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="mizan-auth-token" className="block text-xs text-[#C4BAA6]">
              Access Token
            </label>
            <input
              id="mizan-auth-token"
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Enter CODING_AGENT_AUTH_TOKEN"
              autoFocus
              className="w-full rounded-lg border border-[#C8A36A]/30 bg-[#07111A] px-3 py-2 text-xs text-[#F7F4EC] placeholder:text-[#C4BAA6]/50 focus:border-[#C8A36A] focus:outline-none"
            />
          </div>

          {authError ? (
            <p role="alert" className="text-xs text-red-300">
              {authError}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={submitting || !tokenInput.trim()}
            className="w-full rounded-lg border border-[#C8A36A]/50 bg-[#C8A36A]/20 px-4 py-2 text-xs font-semibold text-[#F7F4EC] transition hover:bg-[#C8A36A]/30 disabled:opacity-40"
          >
            {submitting ? "Unlocking…" : "Unlock Workspace"}
          </button>
        </form>
      </div>
    );
  }

  return <App />;
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");
createRoot(root).render(<RootAuthGate />);
