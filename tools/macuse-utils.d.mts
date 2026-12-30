import type { ChildProcess } from "node:child_process";
import type { MacuseResult, MacuseSession } from "../lib/macuse-session.mjs";

export const REPO_ROOT: string;
export const VERSION: string;

export function ensureDir(path: string): void;
export function writeAtomic(path: string, content: string, mode?: number): void;
/** @throws {TypeError} If the value cannot be serialized as JSON. */
export function writeJsonFile(path: string, value: unknown): void;

export function validationSession(
  session: MacuseSession,
  signal: AbortSignal,
): {
  signal: AbortSignal;
  callTool: (tool: string, input: unknown) => Promise<MacuseResult>;
};
export function withSignals<T>(
  run: (controller: AbortController) => Promise<T>,
): Promise<T | undefined>;
export function withCleanup<T>(
  run: () => Promise<T>,
  cleanup: () => void | Promise<void>,
): Promise<T>;
export function monitorChild(
  child: ChildProcess,
  abort?: AbortSignal,
): {
  closed: Promise<{
    code: number | null;
    signal: ChildProcess["signalCode"];
    error: Error | undefined;
  }>;
  terminate: () => void;
  stop: () => Promise<void>;
};

export interface RunCommandResult {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  durationMs: number;
  status: number | null;
  signal: ChildProcess["signalCode"];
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
