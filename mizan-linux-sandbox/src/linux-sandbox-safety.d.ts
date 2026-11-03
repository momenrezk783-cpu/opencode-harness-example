export const MAX_LINUX_COMMAND_CHARS: number;
export const MAX_SYNC_FILES: number;
export const MAX_SYNC_FILE_BYTES: number;
export const MAX_SYNC_TOTAL_BYTES: number;

export function validateLinuxCommand(value: unknown): string;
export function normalizeSandboxWorkspacePath(value: unknown): string;
export function shouldSyncWorkspacePath(value: unknown): boolean;
export function validateWorkspaceFiles(value: unknown): Array<{ path: string; content: string }>;
