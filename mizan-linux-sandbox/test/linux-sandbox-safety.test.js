import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  MAX_COMMAND_TIMEOUT_SECONDS,
  MAX_LINUX_COMMAND_CHARS,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  MIN_COMMAND_TIMEOUT_SECONDS,
  normalizeCommandTimeout,
  normalizeSandboxCwd,
  normalizeSandboxWorkspacePath,
  shouldSyncWorkspacePath,
  validateLinuxCommand,
  validateWorkspaceFiles
} from "../src/linux-sandbox-safety.js";

test("Linux command validation requires bounded non-empty text", () => {
  assert.equal(validateLinuxCommand("pwd"), "pwd");
  assert.throws(() => validateLinuxCommand("  "), /non-empty/);
  assert.throws(() => validateLinuxCommand("x".repeat(MAX_LINUX_COMMAND_CHARS + 1)), /character limit/);
  assert.throws(() => validateLinuxCommand("echo\0bad"), /null character/);
});

test("normalizeCommandTimeout and normalizeSandboxCwd enforce safe bounds", () => {
  assert.equal(normalizeCommandTimeout(undefined), DEFAULT_COMMAND_TIMEOUT_SECONDS);
  assert.equal(normalizeCommandTimeout(60), 60);
  assert.equal(normalizeCommandTimeout(1), MIN_COMMAND_TIMEOUT_SECONDS);
  assert.equal(normalizeCommandTimeout(999), MAX_COMMAND_TIMEOUT_SECONDS);
  assert.equal(normalizeSandboxCwd(undefined), "/workspace");
  assert.equal(normalizeSandboxCwd("/workspace/sub/dir/"), "/workspace/sub/dir");
  assert.throws(() => normalizeSandboxCwd("/etc"), /inside \/workspace/);
  assert.throws(() => normalizeSandboxCwd("/workspace/../etc"), /invalid path segment/);
});

test("sandbox sync paths are confined to workspace and reject traversal", () => {
  assert.equal(normalizeSandboxWorkspacePath("/workspace/src/index.ts"), "/workspace/src/index.ts");
  assert.throws(() => normalizeSandboxWorkspacePath("/etc/passwd"), /inside \/workspace/);
  assert.throws(() => normalizeSandboxWorkspacePath("/workspace/../secrets"), /invalid path segment/);
  assert.throws(() => normalizeSandboxWorkspacePath("/workspace/a\\b"), /inside \/workspace/);
});

test("sync excludes secrets, git metadata, dependency trees, and caches", () => {
  assert.equal(shouldSyncWorkspacePath("/workspace/src/index.ts"), true);
  assert.equal(shouldSyncWorkspacePath("/workspace/.git/config"), false);
  assert.equal(shouldSyncWorkspacePath("/workspace/node_modules/pkg/index.js"), false);
  assert.equal(shouldSyncWorkspacePath("/workspace/.env.production"), false);
  assert.equal(shouldSyncWorkspacePath("/workspace/.dev.vars"), false);
  assert.equal(shouldSyncWorkspacePath("/workspace/.ssh/id_ed25519"), false);
  assert.equal(shouldSyncWorkspacePath("/workspace/private.pem"), false);
});

test("workspace sync enforces file count, per-file size, total size, and unique paths", () => {
  assert.equal(validateWorkspaceFiles([{ path: "/workspace/a.txt", content: "ok" }]).length, 1);
  assert.throws(() => validateWorkspaceFiles([{ path: "/workspace/a.txt", content: "x".repeat(MAX_SYNC_FILE_BYTES + 1) }]), /file exceeds/);
  assert.throws(() => validateWorkspaceFiles(Array.from({ length: 17 }, (_, index) => ({
    path: "/workspace/total-" + index + ".txt",
    content: "x".repeat(index < 16 ? MAX_SYNC_FILE_BYTES : 1)
  }))), /total limit/);
  assert.throws(() => validateWorkspaceFiles([
    { path: "/workspace/a.txt", content: "one" },
    { path: "/workspace/a.txt", content: "two" }
  ]), /duplicate path/);
  assert.throws(() => validateWorkspaceFiles(Array.from({ length: 201 }, (_, index) => ({
    path: "/workspace/" + index + ".txt", content: "x"
  }))), /at most 200/);
});
