export const MAX_LINUX_COMMAND_CHARS = 8_000;
export const MAX_SYNC_FILES = 200;
export const MAX_SYNC_FILE_BYTES = 256 * 1024;
export const MAX_SYNC_TOTAL_BYTES = 4 * 1024 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 60;
export const MIN_COMMAND_TIMEOUT_SECONDS = 5;
export const MAX_COMMAND_TIMEOUT_SECONDS = 120;

const EXCLUDED_SEGMENTS = new Set([
  ".git", ".wrangler", "node_modules", ".cache", ".next",
  "coverage", "dist", "build", ".turbo"
]);
const SECRET_FILE = /^(?:\.env(?:\..*)?|\.dev\.vars|\.npmrc|\.netrc|credentials(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;
const SECRET_DIRECTORY = new Set([".ssh", ".aws", ".azure", ".gnupg"]);

export function validateLinuxCommand(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("A non-empty Linux shell command is required.");
  }
  if (value.length > MAX_LINUX_COMMAND_CHARS) {
    throw new Error("Linux command exceeds the " + MAX_LINUX_COMMAND_CHARS + "-character limit.");
  }
  if (value.includes("\0")) {
    throw new Error("Linux command contains an invalid null character.");
  }
  return value;
}

export function normalizeCommandTimeout(value) {
  if (value === undefined || value === null) {
    return DEFAULT_COMMAND_TIMEOUT_SECONDS;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return DEFAULT_COMMAND_TIMEOUT_SECONDS;
  }
  return Math.min(
    MAX_COMMAND_TIMEOUT_SECONDS,
    Math.max(MIN_COMMAND_TIMEOUT_SECONDS, Math.round(num))
  );
}

export function normalizeSandboxCwd(value) {
  if (value === undefined || value === null || value === "" || value === "/workspace") {
    return "/workspace";
  }
  if (typeof value !== "string" || value.includes("\\") || value.includes("\0")) {
    throw new Error("Sandbox cwd must be inside /workspace.");
  }
  const trimmed = value.trim().replace(/\/+$/, "");
  if (trimmed === "/workspace") return "/workspace";
  return normalizeSandboxWorkspacePath(trimmed);
}

export function normalizeSandboxWorkspacePath(value) {
  if (typeof value !== "string" || !value.startsWith("/workspace/") ||
      value.includes("\\") || value.includes("\0")) {
    throw new Error("Sandbox sync path must be inside /workspace.");
  }
  const segments = value.slice("/workspace/".length).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Sandbox sync path contains an invalid path segment.");
  }
  return value;
}

export function shouldSyncWorkspacePath(value) {
  let path;
  try {
    path = normalizeSandboxWorkspacePath(value);
  } catch {
    return false;
  }
  const segments = path.slice("/workspace/".length).split("/");
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment) || SECRET_DIRECTORY.has(segment))) {
    return false;
  }
  return !SECRET_FILE.test(segments[segments.length - 1]);
}

export function validateWorkspaceFiles(value) {
  if (!Array.isArray(value) || value.length > MAX_SYNC_FILES) {
    throw new Error("Workspace sync accepts at most " + MAX_SYNC_FILES + " files per command.");
  }
  let totalBytes = 0;
  const seen = new Set();
  const files = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.content !== "string") {
      throw new Error("Workspace sync contains an invalid file entry.");
    }
    const path = normalizeSandboxWorkspacePath(item.path);
    if (!shouldSyncWorkspacePath(path)) continue;
    if (seen.has(path)) throw new Error("Workspace sync contains a duplicate path.");
    const bytes = new TextEncoder().encode(item.content).byteLength;
    if (bytes > MAX_SYNC_FILE_BYTES) {
      throw new Error("Workspace file exceeds the " + MAX_SYNC_FILE_BYTES + "-byte limit: " + path);
    }
    totalBytes += bytes;
    if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
      throw new Error("Workspace sync exceeds the " + MAX_SYNC_TOTAL_BYTES + "-byte total limit.");
    }
    seen.add(path);
    files.push({ path, content: item.content });
  }
  return files;
}
