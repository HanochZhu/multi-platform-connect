import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { dataDir } from "./config.js";
import { killProcessTree } from "./processes.js";
import {
  DEFAULT_JOB_LOG_READ_BYTES,
  DEFAULT_JOB_WAIT_MS,
  MAX_JOB_LOG_READ_BYTES,
  MAX_JOB_WAIT_MS,
  type JobListResult,
  type JobLogStream,
  type JobLogsRequest,
  type JobLogsResult,
  type JobRecord,
  type StartJobRequest,
} from "./protocol.js";

interface JobState {
  record: JobRecord;
  child?: ChildProcess;
  dir: string;
  stdoutStream: WriteStream;
  stderrStream: WriteStream;
  combinedStream: WriteStream;
  timer?: NodeJS.Timeout;
  stopRequested: boolean;
  closed: Promise<void>;
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function clampPositive(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (!value || Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(value)), max);
}

function logFile(dir: string, stream: JobLogStream): string {
  return path.join(dir, `${stream}.log`);
}

function isJobLogStream(value: string): value is JobLogStream {
  return value === "stdout" || value === "stderr" || value === "combined";
}

async function readLogSlice(
  filePath: string,
  offset: number,
  limit: number,
): Promise<{ size: number; offset: number; buffer: Buffer }> {
  try {
    const handle = await open(filePath, "r");
    try {
      const size = (await handle.stat()).size;
      const start = Math.min(Math.max(0, offset), size);
      const length = Math.min(limit, size - start);
      const buffer = Buffer.alloc(length);
      if (length > 0) {
        await handle.read(buffer, 0, length, start);
      }
      return { size, offset: start, buffer };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingFile(error)) {
      return { size: 0, offset: 0, buffer: Buffer.alloc(0) };
    }
    throw error;
  }
}

async function closeLogStreams(state: JobState): Promise<void> {
  state.stdoutStream.end();
  state.stderrStream.end();
  state.combinedStream.end();
  await Promise.all([
    finished(state.stdoutStream).catch(() => undefined),
    finished(state.stderrStream).catch(() => undefined),
    finished(state.combinedStream).catch(() => undefined),
  ]);
}

export class JobStore {
  private readonly jobs = new Map<string, JobState>();

  constructor(private readonly rootDir = path.join(dataDir(), "jobs")) {}

  async start(request: StartJobRequest, sessionId?: string): Promise<JobRecord> {
    const command = request.command?.trim();
    if (!command) {
      throw new Error("command is required");
    }

    const args = request.args ?? [];
    const shell = request.shell ?? args.length === 0;
    const cwd = request.cwd?.trim() || process.cwd();
    const timeoutMs =
      request.timeoutMs && request.timeoutMs > 0 ? Math.floor(request.timeoutMs) : null;
    const jobId = randomUUID();
    const dir = path.join(this.rootDir, jobId);
    await mkdir(dir, { recursive: true });

    const stdoutStream = createWriteStream(logFile(dir, "stdout"));
    const stderrStream = createWriteStream(logFile(dir, "stderr"));
    const combinedStream = createWriteStream(logFile(dir, "combined"));
    const record: JobRecord = {
      jobId,
      sessionId,
      pid: null,
      command,
      args,
      cwd,
      shell,
      timeoutMs,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMs: null,
      timedOut: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      combinedBytes: 0,
    };

    const child = spawn(command, shell ? [] : args, {
      cwd,
      env: { ...process.env, ...request.env },
      shell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    record.pid = child.pid ?? null;

    const state: JobState = {
      record,
      child,
      dir,
      stdoutStream,
      stderrStream,
      combinedStream,
      stopRequested: false,
      closed: Promise.resolve(),
    };
    this.jobs.set(jobId, state);
    await this.persist(state);

    const started = Date.now();
    const append = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      const target = stream === "stdout" ? stdoutStream : stderrStream;
      target.write(chunk);
      combinedStream.write(chunk);
      if (stream === "stdout") {
        record.stdoutBytes += chunk.byteLength;
      } else {
        record.stderrBytes += chunk.byteLength;
      }
      record.combinedBytes += chunk.byteLength;
    };

    child.stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));

    if (timeoutMs) {
      state.timer = setTimeout(() => {
        record.timedOut = true;
        void this.stop(jobId);
      }, timeoutMs);
      state.timer.unref();
    }

    state.closed = new Promise((resolve) => {
      const finish = async (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
        error?: string,
      ): Promise<void> => {
        if (record.endedAt) {
          resolve();
          return;
        }
        if (state.timer) {
          clearTimeout(state.timer);
        }
        await closeLogStreams(state);
        record.exitCode = exitCode;
        record.signal = signal;
        record.endedAt = new Date().toISOString();
        record.durationMs = Date.now() - started;
        record.status = state.stopRequested || record.timedOut ? "stopped" : "exited";
        if (error) {
          record.error = error;
        }
        state.child = undefined;
        await this.persist(state);
        resolve();
      };

      child.on("error", (error) => {
        void finish(null, null, error.message);
      });
      child.on("close", (exitCode, signal) => {
        void finish(exitCode, signal);
      });
    });

    return { ...record };
  }

  get(jobId: string): JobRecord {
    return { ...this.require(jobId).record };
  }

  list(): JobListResult {
    const jobs = [...this.jobs.values()]
      .map((state) => ({ ...state.record }))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return { jobs };
  }

  async logs(jobId: string, request: JobLogsRequest = {}): Promise<JobLogsResult> {
    const state = this.require(jobId);
    const stream = request.stream ?? "combined";
    if (!isJobLogStream(stream)) {
      throw new Error("stream must be stdout, stderr, or combined");
    }
    const filePath = logFile(state.dir, stream);
    const limit = clampPositive(
      request.tailBytes ?? request.limit,
      DEFAULT_JOB_LOG_READ_BYTES,
      MAX_JOB_LOG_READ_BYTES,
    );
    let offset = Math.max(0, Math.floor(request.offset ?? 0));
    if (request.tailBytes && request.tailBytes > 0) {
      const probe = await readLogSlice(filePath, 0, 0);
      offset = Math.max(0, probe.size - Math.floor(request.tailBytes));
    }
    const slice = await readLogSlice(filePath, offset, limit);
    const nextOffset = slice.offset + slice.buffer.byteLength;
    return {
      jobId,
      stream,
      status: state.record.status,
      offset: slice.offset,
      nextOffset,
      size: slice.size,
      eof: state.record.status !== "running" && nextOffset >= slice.size,
      text: slice.buffer.toString("utf8"),
      exitCode: state.record.exitCode,
    };
  }

  async wait(jobId: string, timeoutMs?: number): Promise<JobRecord> {
    const state = this.require(jobId);
    if (state.record.status !== "running") {
      return { ...state.record };
    }
    const waitMs = clampPositive(timeoutMs, DEFAULT_JOB_WAIT_MS, MAX_JOB_WAIT_MS);
    await Promise.race([
      state.closed,
      new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs).unref();
      }),
    ]);
    return { ...state.record };
  }

  async stop(jobId: string): Promise<JobRecord> {
    const state = this.require(jobId);
    if (state.record.status !== "running") {
      return { ...state.record };
    }
    state.stopRequested = true;
    const pid = state.record.pid;
    if (pid) {
      await killProcessTree(pid, false);
      setTimeout(() => {
        if (state.record.endedAt === null && state.record.pid) {
          void killProcessTree(state.record.pid, true);
        }
      }, 1_000).unref();
    } else {
      state.child?.kill("SIGTERM");
    }
    await Promise.race([
      state.closed,
      new Promise<void>((resolve) => {
        setTimeout(resolve, 2_000).unref();
      }),
    ]);
    return { ...state.record };
  }

  async close(): Promise<void> {
    const running = [...this.jobs.values()].filter((state) => state.record.status === "running");
    await Promise.all(running.map((state) => this.stop(state.record.jobId)));
  }

  private require(jobId: string): JobState {
    const state = this.jobs.get(jobId);
    if (!state) {
      throw new Error(`Unknown job "${jobId}"`);
    }
    return state;
  }

  private async persist(state: JobState): Promise<void> {
    await writeFile(path.join(state.dir, "meta.json"), `${JSON.stringify(state.record, null, 2)}\n`);
  }
}
