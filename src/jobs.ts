import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, type WriteStream } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dataDir } from "./config.js";
import { killProcessTree } from "./processes.js";
import {
  DEFAULT_JOB_LOG_READ_BYTES,
  DEFAULT_JOB_STATUS_TAIL_BYTES,
  DEFAULT_JOB_WAIT_MS,
  MAX_JOB_LOG_READ_BYTES,
  MAX_JOB_WAIT_MS,
  type JobEvent,
  type JobEventsResult,
  type JobListResult,
  type JobLogStream,
  type JobLogsRequest,
  type JobLogsResult,
  type JobRecord,
  type JobStdinRequest,
  type JobStdinResult,
  type StartJobRequest,
  type WaitJobResult,
} from "./protocol.js";

const execFileAsync = promisify(execFile);
const RECENT_OUTPUT_CHARS = 4_000;
const PTY_HELPER = fileURLToPath(new URL("../helpers/pty_run.py", import.meta.url));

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
  recent: string;
}

interface LaunchSpec {
  command: string;
  args: string[];
  shell: boolean;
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

function unbufferedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    NSUnbufferedIO: "YES",
    ...extra,
  };
}

function pythonBinary(): string {
  for (const candidate of ["/usr/bin/python3", "/usr/local/bin/python3"]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "python3";
}

function ptyLaunch(command: string, args: string[], shell: boolean): LaunchSpec | undefined {
  if (process.platform === "win32" || !existsSync(PTY_HELPER)) {
    return undefined;
  }
  const childArgs = shell ? ["/bin/sh", "-c", command] : [command, ...args];
  return {
    command: pythonBinary(),
    args: ["-u", PTY_HELPER, ...childArgs],
    shell: false,
  };
}

function decodeBytes(data: string, encoding: "utf8" | "base64" | undefined): Buffer {
  return Buffer.from(data, encoding === "base64" ? "base64" : "utf8");
}

function normalizeChunk(chunk: Buffer): Buffer {
  const text = chunk.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return Buffer.from(text, "utf8");
}

function appendRecent(current: string, chunk: Buffer): string {
  const next = current + chunk.toString("utf8");
  return next.length > RECENT_OUTPUT_CHARS ? next.slice(-RECENT_OUTPUT_CHARS) : next;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

function eventVisible(event: JobEvent, sessionId?: string): boolean {
  return !sessionId || event.sessionId === sessionId;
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

function processAlive(pid: number | null): boolean {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readCpuPercent(pid: number | null): Promise<number | null> {
  if (!pid || process.platform === "win32") {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "pcpu="], {
      timeout: 1_000,
    });
    const value = Number(stdout.trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export class JobStore {
  private readonly jobs = new Map<string, JobState>();
  private readonly events: JobEvent[] = [];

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
    const pty = request.pty === false ? undefined : ptyLaunch(command, args, shell);
    const launch: LaunchSpec = pty ?? {
      command,
      args: shell ? [] : args,
      shell,
    };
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
      pty: Boolean(pty),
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
      alive: true,
      cpuPercent: null,
      lastOutputAt: null,
      recentOutput: "",
    };

    const child = spawn(launch.command, launch.args, {
      cwd,
      env: unbufferedEnv(request.env),
      shell: launch.shell,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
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
      recent: "",
    };
    this.jobs.set(jobId, state);
    await this.persist(state);

    const started = Date.now();
    const append = (stream: "stdout" | "stderr", raw: Buffer): void => {
      const chunk = normalizeChunk(raw);
      const target = stream === "stdout" ? stdoutStream : stderrStream;
      target.write(chunk);
      combinedStream.write(chunk);
      if (stream === "stdout") {
        record.stdoutBytes += chunk.byteLength;
      } else {
        record.stderrBytes += chunk.byteLength;
      }
      record.combinedBytes += chunk.byteLength;
      record.lastOutputAt = new Date().toISOString();
      state.recent = appendRecent(state.recent, chunk);
      record.recentOutput = state.recent;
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
        record.alive = false;
        record.cpuPercent = null;
        if (error) {
          record.error = error;
        }
        state.child = undefined;
        this.events.push({
          jobId,
          sessionId,
          command,
          status: record.status,
          exitCode,
          endedAt: record.endedAt,
          recentOutput: state.recent,
        });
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

    return this.snapshot(state);
  }

  get(jobId: string, sessionId?: string): JobRecord {
    return this.snapshot(this.require(jobId, sessionId));
  }

  async inspect(jobId: string, sessionId?: string): Promise<JobRecord> {
    const record = this.snapshot(this.require(jobId, sessionId));
    if (record.status === "running") {
      record.cpuPercent = await readCpuPercent(record.pid);
    }
    return record;
  }

  list(sessionId?: string): JobListResult {
    const jobs = [...this.jobs.values()]
      .filter((state) => !sessionId || state.record.sessionId === sessionId)
      .map((state) => this.snapshot(state))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return { jobs };
  }

  async logs(jobId: string, request: JobLogsRequest = {}, sessionId?: string): Promise<JobLogsResult> {
    const state = this.require(jobId, sessionId);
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

  async wait(jobId: string, timeoutMs?: number, sessionId?: string): Promise<WaitJobResult> {
    const state = this.require(jobId, sessionId);
    if (state.record.status === "running") {
      const waitMs = clampPositive(timeoutMs, DEFAULT_JOB_WAIT_MS, MAX_JOB_WAIT_MS);
      await Promise.race([state.closed, delay(waitMs)]);
    }
    const job = await this.inspect(jobId, sessionId);
    const logs = await this.logs(
      jobId,
      { stream: "combined", tailBytes: DEFAULT_JOB_STATUS_TAIL_BYTES },
      sessionId,
    );
    const completed = job.status !== "running";
    return {
      job,
      timedOut: !completed,
      completed,
      logs,
    };
  }

  async writeStdin(
    jobId: string,
    request: JobStdinRequest,
    sessionId?: string,
  ): Promise<JobStdinResult> {
    const state = this.require(jobId, sessionId);
    const stdin = state.child?.stdin;
    if (state.record.status !== "running" || !stdin) {
      throw new Error(`Job "${jobId}" is not accepting stdin`);
    }
    const buffer = decodeBytes(request.data, request.encoding);
    await new Promise<void>((resolve, reject) => {
      stdin.write(buffer, (error) => (error ? reject(error) : resolve()));
    });
    if (request.end) {
      stdin.end();
    }
    return { ok: true, jobId, bytes: buffer.byteLength };
  }

  drainEvents(sessionId?: string): JobEventsResult {
    const events = this.events.filter((event) => eventVisible(event, sessionId));
    const kept = sessionId ? this.events.filter((event) => !eventVisible(event, sessionId)) : [];
    this.events.length = 0;
    this.events.push(...kept);
    return { events };
  }

  async stop(jobId: string, sessionId?: string): Promise<JobRecord> {
    const state = this.require(jobId, sessionId);
    if (state.record.status !== "running") {
      return this.snapshot(state);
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
    await Promise.race([state.closed, delay(2_000)]);
    return this.snapshot(state);
  }

  async stopSession(sessionId: string): Promise<void> {
    const running = [...this.jobs.values()].filter(
      (state) => state.record.sessionId === sessionId && state.record.status === "running",
    );
    await Promise.all(running.map((state) => this.stop(state.record.jobId, sessionId)));
  }

  async close(): Promise<void> {
    const running = [...this.jobs.values()].filter((state) => state.record.status === "running");
    await Promise.all(running.map((state) => this.stop(state.record.jobId)));
  }

  private snapshot(state: JobState): JobRecord {
    return {
      ...state.record,
      recentOutput: state.recent,
      alive: state.record.status === "running" && processAlive(state.record.pid),
    };
  }

  private require(jobId: string, sessionId?: string): JobState {
    const state = this.jobs.get(jobId);
    if (!state) {
      throw new Error(`Unknown job "${jobId}"`);
    }
    if (sessionId && state.record.sessionId && state.record.sessionId !== sessionId) {
      throw new Error(`Unknown job "${jobId}"`);
    }
    return state;
  }

  private async persist(state: JobState): Promise<void> {
    await writeFile(path.join(state.dir, "meta.json"), `${JSON.stringify(state.record, null, 2)}\n`);
  }
}
