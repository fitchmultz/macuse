export const REPO_ROOT: string;
export const VERSION: string;

export function ensureDir(path: string): void;
export function writeJsonFile(path: string, value: unknown): void;

export interface RunCommandResult {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  durationMs: number;
  status: number | null;
  signal: string | null;
  error: string | null;
  stdout: string;
  stderr: string;
  ok: boolean;
}
export interface RunCommandOptions {
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  input?: string | undefined;
  timeoutMs?: number | undefined;
  maxBuffer?: number | undefined;
}
export function runCommand(
  name: string,
  command: string,
  args?: string[],
  opts?: RunCommandOptions,
): RunCommandResult;
export function markdownTable(headers: unknown[], rows: unknown[][]): string;
/** First nonempty text value, or null. */
export function firstText(values: (string | null | undefined)[]): string | null;
