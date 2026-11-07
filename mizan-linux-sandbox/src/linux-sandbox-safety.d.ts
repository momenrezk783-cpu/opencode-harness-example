export const MAX_LINUX_COMMAND_CHARS: number;
export const MAX_SYNC_FILES: number;
export const MAX_SYNC_FILE_BYTES: number;
export const MAX_SYNC_TOTAL_BYTES: number;
export const DEFAULT_COMMAND_TIMEOUT_SECONDS: number;
export const MIN_COMMAND_TIMEOUT_SECONDS: number;
export const MAX_COMMAND_TIMEOUT_SECONDS: number;

export function validateLinuxCommand(value: unknown): string;
export function normalizeCommandTimeout(value: unknown): number;
export function normalizeSandboxCwd(value: unknown): string;
export function normalizeSandboxWorkspacePath(value: unknown): string;
export function shouldSyncWorkspacePath(value: unknown): boolean;
export function validateWorkspaceFiles(value: unknown): Array<{ path: string; content: string }>;
