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
import type { OpenCodeMessage } from "agents/harness/opencode";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Streamdown } from "streamdown";
import {
  partTexts,
  useOpenCodeSession,
  type LiveText
} from "./use-opencode-session";
import type { ModelSelectionPolicy } from "./model-router";
import "./styles.css";

const OBJECT_KEY = "opencode-harness-object";
const SESSION_KEY = "opencode-harness-session";
const ROOT_SESSION = "ses_root";
const MODEL = "@cf/zai-org/glm-4.7-flash";

const CAPABILITY_PILLS = [
  {
    icon: <GearIcon size={14} weight="duotone" />,
    label: "Analyze Workers",
    value:
      "Use cloudflare_list_workers and cloudflare_analyze_worker to check all Cloudflare Workers in the account and suggest improvements without making any edits."
  },
  {
    icon: <GitBranchIcon size={14} weight="duotone" />,
    label: "GitHub Repo & PRs",
    value:
      "Inspect the repository structure and recent commits using github_list_files and github_get_diff, then summarize the current branch status."
  },
  {
    icon: <CodeIcon size={14} weight="duotone" />,
    label: "Inspect Workspace",
    value:
      "Use exec to run JavaScript that lists /workspace and returns the size of each file."
  },
  {
    icon: <TerminalIcon size={14} weight="duotone" />,
    label: "Linux Sandbox",
    value:
      "Propose running a diagnostic check inside MizanDevSandbox and ask for my confirmation first."
  },
  {
    icon: <FilePlusIcon size={14} weight="duotone" />,
    label: "Write File",
    value:
      "Propose writing a configuration summary to /workspace/mizan-status.md and ask for my permission first."
  },
  {
    icon: <ShieldCheckIcon size={14} weight="duotone" />,
    label: "Safe Frame Audit",
    value:
      "Inspect all Worker bindings and secrets configuration in Safe Frame Read-Only mode and report any security recommendations."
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

function ToolCard({ part }: { part: ToolPart }) {
  const { status } = part.state;
  const output = toolOutput(part);
  const failed = status === "error";
  const done = status === "completed";
  return (
    <details className="rounded-xl border border-[#C8A36A]/25 bg-[#082840]/45 backdrop-blur-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 px-3.5 py-2.5">
        {failed ? (
          <XCircleIcon size={15} className="text-red-400" />
        ) : done ? (
          <CheckCircleIcon size={15} className="text-[#C8A36A]" />
        ) : (
          <GearIcon size={15} className="animate-spin text-[#C8A36A]" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs text-[#F7F4EC]">
          <span className="font-mono font-semibold text-[#C8A36A]">
            {part.name}
          </span>
          {output ? (
            <span className="ml-2 text-[#C4BAA6]">{output}</span>
          ) : null}
        </span>
        <Badge variant={failed ? "destructive" : "secondary"}>
          {failed ? "Failed" : done ? "Done" : "Running"}
        </Badge>
      </summary>
      <div className="space-y-3 border-t border-[#C8A36A]/15 px-3.5 py-3">
        <div>
          <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#C4BAA6]">
            Input
          </p>
          <Block value={part.state.input} />
        </div>
        {output ? (
          <div>
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#C4BAA6]">
              Output
            </p>
            <Block value={output} />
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
  live
}: {
  message: Assistant;
  live: LiveText | undefined;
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
              return <ToolCard key={key} part={part} />;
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
  live
}: {
  message: OpenCodeMessage;
  live: Readonly<Record<string, LiveText>>;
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
      return <AssistantMessage message={message} live={live[message.id]} />;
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

function App() {
  const [object] = useState(getObject);
  // Start in a neutral welcome state; do not restore the previous transcript.
  const [session, setSession] = useState("");
  const [sessionSelected, setSessionSelected] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [sessionsOpen, setSessionsOpen] = useState(
    () => window.matchMedia("(min-width: 1024px)").matches
  );
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [fileTabs, setFileTabs] = useState<Array<{
    path: string;
    content: string;
    size: number;
    modifiedAt: number;
  }>>([]);
  const [activeTab, setActiveTab] = useState("chat");
  const [pendingAttachments, setPendingAttachments] = useState<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const {
    status,
    messages,
    busy,
    pending,
    sessions,
    modelRouter,
    mcpServers,
    manageMcp,
    workspaceEntries,
    workspacePath,
    workspaceFile,
    browseWorkspace,
    openWorkspaceFile,
    live,
    error,
    submit: submitPrompt,
    abort,
    create,
    setModelPolicy,
    fail
  } = useOpenCodeSession(object, session, () => {
    localStorage.removeItem(SESSION_KEY);
    setSessionSelected(false);
    setSession("");
  });

  const connected = status === "open";

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, live, busy]);

  useEffect(() => {
    if (!workspaceFile) return;
    setFileTabs((current) => {
      const next = current.filter((file) => file.path !== workspaceFile.path);
      return [...next, workspaceFile];
    });
    setActiveTab(workspaceFile.path);
  }, [workspaceFile]);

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

  const choose = (next: string) => {
    localStorage.setItem(SESSION_KEY, next);
    setSessionSelected(true);
    setSessionsOpen(false);
    setSession(next);
  };

  const submit = async (whenBusy: "followUp" | "steer" = "followUp") => {
    const text = prompt.trim();
    if ((!text && pendingAttachments.length === 0) || !connected || !sessionSelected) return;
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
    } catch (cause) {
      fail(cause);
    }
  };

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
          disabled={!sessionSelected}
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
            !sessionSelected
              ? "Choose a chat or start New chat to begin..."
              : busy
                ? "Queue a follow-up, or steer the running Mizan coding agent..."
                : "Ask anything, or task Mizan Coding Agent..."
          }
          aria-label="Message Mizan Coding Agent"
          disabled={!connected || !sessionSelected}
          rows={empty ? 3 : 2}
          className="w-full !border-0 !bg-transparent text-sm !text-[#F7F4EC] placeholder:!text-[#C4BAA6]/65 !shadow-none !ring-0 !outline-none focus:!ring-0"
        />

        {/* Composer Bottom Toolbar (Kimi Layout: Left "+", Model/Action right) */}
        <div className="mt-2 flex items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!sessionSelected}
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
                  "Use exec to list all files in /workspace and inspect the project layout."
                )
              }
              title="Quick workspace action"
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
                disabled={!connected || !sessionSelected || (prompt.trim() === "" && pendingAttachments.length === 0)}
                className="mizan-send-btn"
              >
                <ArrowUpIcon size={16} weight="bold" />
              </button>
            )}
          </div>
        </div>

        {/* Sub-bar inside composer: Choose workspace / Plugins (Kimi pattern) */}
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
          </div>
          <span className="font-mono text-[11px] text-[#C4BAA6]/75">
            Safe Frame · Durable Object
          </span>
        </div>
      </div>
    </form>
  );

  return (
    <div className="mizan-kimi-shell">
      {/* Left Collapsible Sidebar (Kimi Layout + Mizan Tools) */}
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

          {/* Kimi-Style Tool Navigation adapted to Mizan Actual Capabilities */}
          <div className="space-y-0.5 border-b border-[#C8A36A]/15 pb-3">
            <button
              type="button"
              onClick={() =>
                setPrompt(
                  "Use cloudflare_list_workers and cloudflare_analyze_worker to inspect all Mizan Cloudflare Workers."
                )
              }
              className="mizan-sidebar-nav-item w-full text-left"
            >
              <BrainIcon size={15} className="text-[#C8A36A]" />
              <span>My Mizan Agent</span>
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
              onClick={() =>
                setPrompt(
                  "Inspect GitHub repository files and recent Pull Requests using github_list_files."
                )
              }
              className="mizan-sidebar-nav-item w-full text-left"
            >
              <GitBranchIcon size={15} className="text-[#C8A36A]" />
              <span>GitHub & PRs</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setPrompt(
                  "Check MizanDevSandbox container readiness and workspace files."
                )
              }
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
                <button type="button" onClick={() => manageMcp({ type: "mcp_list" })} className="text-[11px] text-[#C8A36A]">Refresh</button>
              </div>
              <form
                className="space-y-2 px-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!mcpName.trim() || !mcpUrl.trim()) return;
                  manageMcp({ type: "mcp_add", name: mcpName, url: mcpUrl });
                  setMcpName("");
                  setMcpUrl("");
                }}
              >
                <input value={mcpName} onChange={(event) => setMcpName(event.target.value)} placeholder="Server name" aria-label="MCP server name" className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#07111A] px-2.5 py-2 text-xs text-[#F7F4EC] placeholder:text-[#C4BAA6]/60" />
                <input value={mcpUrl} onChange={(event) => setMcpUrl(event.target.value)} placeholder="https://example.com/mcp" aria-label="Remote MCP URL" type="url" className="w-full rounded-lg border border-[#C8A36A]/25 bg-[#07111A] px-2.5 py-2 text-xs text-[#F7F4EC] placeholder:text-[#C4BAA6]/60" />
                <button type="submit" disabled={!connected || !mcpName.trim() || !mcpUrl.trim()} className="w-full rounded-lg border border-[#C8A36A]/40 bg-[#C8A36A]/15 px-3 py-2 text-xs font-semibold text-[#F7F4EC] disabled:opacity-40">Add remote server</button>
              </form>
              <div className="mt-3 space-y-2 px-2">
                {mcpServers.length === 0 ? <p className="text-xs text-[#C4BAA6]/70">No external MCP servers connected yet.</p> : mcpServers.map((server) => (
                  <div key={server.name} className="rounded-lg border border-[#C8A36A]/20 bg-[#082840]/45 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-semibold text-[#F7F4EC]">{server.name}</span>
                      <span className="shrink-0 text-[10px] text-[#C8A36A]">{server.status ?? (server.enabled ? "starting" : "disabled")}</span>
                    </div>
                    <p className="mt-1 truncate font-mono text-[10px] text-[#C4BAA6]/70">{server.url}</p>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <button type="button" disabled={!connected} onClick={() => manageMcp({ type: "mcp_set_enabled", name: server.name, enabled: !server.enabled })} className="text-[11px] text-[#C8A36A]">{server.enabled ? "Disable" : "Enable"}</button>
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
              <button type="button" aria-label="Refresh workspace files" title="Refresh" onClick={() => browseWorkspace(workspacePath)} className="rounded-md p-1 text-[#C8A36A] hover:bg-[#082840]">
                <RefreshIcon size={14} />
              </button>
            </div>
            <div className="mb-2 flex items-center gap-1 px-2">
              <button type="button" disabled={workspacePath === "/workspace"} onClick={() => browseWorkspace(workspaceParent)} className="rounded-md p-1 text-[#C8A36A] disabled:opacity-30" aria-label="Go to parent folder">
                <CaretLeftIcon size={14} />
              </button>
              <span className="min-w-0 truncate font-mono text-[10px] text-[#C4BAA6]/75">{workspacePath}</span>
            </div>
            {error ? <p role="alert" className="mx-2 mb-2 rounded-md border border-red-500/25 bg-red-500/10 px-2 py-1.5 text-[10px] text-red-200">{error}</p> : null}
            <div className="max-h-56 space-y-0.5 overflow-y-auto px-1">
              {workspaceEntries.length === 0 ? (
                <p className="px-3 py-2 text-[11px] text-[#C4BAA6]/60">This folder is empty.</p>
              ) : workspaceEntries.map((entry) => (
                <button
                  key={entry.path}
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
                <button
                  type="button"
                  key={info.id}
                  onClick={() => choose(info.id)}
                  data-active={info.id === session}
                  className="mizan-sidebar-nav-item w-full text-left text-xs"
                >
                  {info.busy ? (
                    <GearIcon
                      size={13}
                      className=" shrink-0 animate-spin text-[#C8A36A]"
                    />
                  ) : (
                    <span className="size-2 shrink-0 rounded-full bg-[#C8A36A]/50" />
                  )}
                  <span className="flex-1 truncate">
                    {info.title ??
                      (info.id === ROOT_SESSION ? "Main Session" : info.id.slice(-10))}
                  </span>
                  {info.parent ? (
                    <span className="text-[10px] text-[#C8A36A]">fork</span>
                  ) : null}
                </button>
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
                  Session: <strong className="text-[#F7F4EC]">{session}</strong>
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

          <div className="mizan-file-tabs mt-3" role="tablist" aria-label="Open workspace files">
            <button type="button" role="tab" aria-selected={activeTab === "chat"} onClick={() => setActiveTab("chat")} className={"mizan-file-tab " + (activeTab === "chat" ? "is-active" : "")}>
              <BrainIcon size={14} />
              <span>Chat</span>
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

        {/* Main Body: File tabs and the active chat share one workspace surface. */}
        {activeTab !== "chat" ? (
          <>
          <main className="mizan-file-viewer min-h-0 flex-1 overflow-hidden px-4 pb-3 sm:px-6">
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
          <main className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-12">
            <div className="w-full max-w-3xl">
              {/* Centered Brand Title (KIMI style -> MIZAN) */}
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
                    onClick={() => setPrompt(pill.value)}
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
            <main className="mizan-chat-transcript min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto max-w-3xl space-y-5 px-5 py-6">
                {visible.map((message) => (
                  <Message key={message.id} message={message} live={live} />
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

                {error ? (
                  <div
                    role="alert"
                    className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300"
                  >
                    {error}
                  </div>
                ) : null}

                <div ref={endRef} />
              </div>
            </main>

            <div className="shrink-0 px-4 pt-2 pb-1">
              <div className="mx-auto max-w-3xl">{renderComposer()}</div>
            </div>
          </>
        )}

        {/* Footer (Kimi Style Bottom Legal / Attribution Bar) */}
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
