import { spawn } from "node:child_process";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_OUTPUT_BYTES,
  MAX_COMMAND_TIMEOUT_MS,
  type ExecRequest,
  type ExecResult,
} from "./protocol.js";

function clampTimeout(timeoutMs: number | undefined): number {
  if (!timeoutMs || Number.isNaN(timeoutMs)) {
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  return Math.min(Math.max(1_000, timeoutMs), MAX_COMMAND_TIMEOUT_MS);
}

function unbufferedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    ...extra,
  };
}

function appendLimited(current: string, chunk: Buffer, truncated: { value: boolean }): string {
  if (truncated.value) {
    return current;
  }
  const next = current + chunk.toString("utf8");
  if (Buffer.byteLength(next, "utf8") <= MAX_COMMAND_OUTPUT_BYTES) {
    return next;
  }
  truncated.value = true;
  return Buffer.from(next, "utf8").subarray(0, MAX_COMMAND_OUTPUT_BYTES).toString("utf8");
}

export async function runCommand(request: ExecRequest): Promise<ExecResult> {
  const command = request.command?.trim();
  if (!command) {
    throw new Error("command is required");
  }

  const args = request.args ?? [];
  const shell = request.shell ?? args.length === 0;
  const cwd = request.cwd?.trim() || process.cwd();
  const timeoutMs = clampTimeout(request.timeoutMs);
  const started = Date.now();
  const truncated = { value: false };

  return await new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(command, shell ? [] : args, {
      cwd,
      env: unbufferedEnv(request.env),
      shell,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 1_000).unref();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendLimited(stdout, chunk, truncated);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendLimited(stderr, chunk, truncated);
    });

    function finish(complete: () => void): void {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      complete();
    }

    child.on("error", (error) => {
      finish(() => reject(error));
    });

    child.on("close", (exitCode, signal) => {
      finish(() =>
        resolve({
          command,
          args,
          cwd,
          shell,
          timeoutMs,
          exitCode,
          signal,
          stdout,
          stderr,
          durationMs: Date.now() - started,
          timedOut,
          truncated: truncated.value,
        }),
      );
    });
  });
}
