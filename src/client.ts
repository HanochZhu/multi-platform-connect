import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CONTROL_SESSION_HEADER } from "./control-session.js";
import { deviceUrl } from "./net.js";
import type {
  CreateControlSessionResult,
  DeviceInfo,
  DisplayInfo,
  EndControlSessionResult,
  ExecRequest,
  ExecResult,
  FileListResult,
  FileReadRequest,
  FileReadResult,
  FileStatResult,
  InputRequest,
  InputResult,
  JobListResult,
  JobLogsRequest,
  JobLogsResult,
  JobRecord,
  KillProcessRequest,
  KillProcessResult,
  ListControlSessionsResult,
  PairPendingResult,
  PairResult,
  ProcessListResult,
  ScreenshotResult,
  StartJobRequest,
} from "./protocol.js";

export class PairingPendingError extends Error {
  readonly code: string;
  readonly deviceId: string;
  readonly deviceName: string;

  constructor(pending: PairPendingResult) {
    super(`pairing confirmation required: ${pending.code}`);
    this.name = "PairingPendingError";
    this.code = pending.code;
    this.deviceId = pending.deviceId;
    this.deviceName = pending.deviceName;
  }
}

export interface ClientIdentity {
  deviceId: string;
  deviceName: string;
}

function isPairPendingResult(payload: unknown): payload is PairPendingResult {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const value = payload as Partial<PairPendingResult>;
  return value.pending === true && typeof value.code === "string" && Boolean(value.code);
}

interface RequestOptions {
  method: string;
  timeoutMs: number;
  auth: boolean;
  body?: unknown;
  rawBody?: Buffer;
  sessionId?: string;
  query?: Record<string, string | number | undefined>;
}

function withQuery(pathname: string, query?: Record<string, string | number | undefined>): string {
  if (!query) {
    return pathname;
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") {
      params.set(key, String(value));
    }
  }
  const encoded = params.toString();
  return encoded ? `${pathname}?${encoded}` : pathname;
}

export class AgentClient {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private token: string,
    private readonly identity?: ClientIdentity,
  ) {}

  async health(timeoutMs = 1_500): Promise<boolean> {
    try {
      const response = await this.request("/health", {
        method: "GET",
        timeoutMs,
        auth: false,
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async pair(timeoutMs = 5_000): Promise<PairResult> {
    if (!this.identity) {
      throw new Error("Cannot pair without a local device identity");
    }
    const response = await this.request("/v1/pair", {
      method: "POST",
      timeoutMs,
      auth: false,
      body: {
        deviceId: this.identity.deviceId,
        deviceName: this.identity.deviceName,
      },
    });
    const payload = (await response.json()) as (PairResult | PairPendingResult) & {
      error?: string;
    };
    if (isPairPendingResult(payload)) {
      throw new PairingPendingError(payload);
    }
    if (!response.ok) {
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    this.token = payload.token;
    return payload;
  }

  async info(timeoutMs = 3_000): Promise<DeviceInfo> {
    return this.json<DeviceInfo>("/v1/info", { method: "GET", timeoutMs, auth: true });
  }

  async createControlSession(timeoutMs = 5_000): Promise<CreateControlSessionResult> {
    return this.json<CreateControlSessionResult>("/v1/control/sessions", {
      method: "POST",
      timeoutMs,
      auth: true,
      body: {
        controllerId: this.identity?.deviceId,
        controllerName: this.identity?.deviceName,
      },
    });
  }

  async listControlSessions(timeoutMs = 5_000): Promise<ListControlSessionsResult> {
    return this.json<ListControlSessionsResult>("/v1/control/sessions", {
      method: "GET",
      timeoutMs,
      auth: true,
    });
  }

  async endControlSession(sessionId: string, timeoutMs = 5_000): Promise<EndControlSessionResult> {
    return this.json<EndControlSessionResult>("/v1/control/end", {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
      body: { sessionId },
    });
  }

  async screenshot(timeoutMs = 20_000, sessionId?: string): Promise<ScreenshotResult> {
    return this.json<ScreenshotResult>("/v1/screenshot", {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
    });
  }

  async exec(request: ExecRequest, timeoutMs?: number, sessionId?: string): Promise<ExecResult> {
    const wait = timeoutMs ?? (request.timeoutMs ?? 60_000) + 5_000;
    return this.json<ExecResult>("/v1/exec", {
      method: "POST",
      timeoutMs: wait,
      auth: true,
      sessionId,
      body: request,
    });
  }

  async startJob(request: StartJobRequest, sessionId?: string, timeoutMs = 10_000): Promise<JobRecord> {
    return this.json<JobRecord>("/v1/jobs", {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
      body: request,
    });
  }

  async listJobs(sessionId?: string, timeoutMs = 5_000): Promise<JobListResult> {
    return this.json<JobListResult>("/v1/jobs", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
    });
  }

  async getJob(jobId: string, sessionId?: string, timeoutMs = 5_000): Promise<JobRecord> {
    return this.json<JobRecord>(`/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
    });
  }

  async jobLogs(
    jobId: string,
    request: JobLogsRequest = {},
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<JobLogsResult> {
    return this.json<JobLogsResult>(`/v1/jobs/${encodeURIComponent(jobId)}/logs`, {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      query: {
        stream: request.stream,
        offset: request.offset,
        limit: request.limit,
        tailBytes: request.tailBytes,
      },
    });
  }

  async waitJob(
    jobId: string,
    timeoutMs = 30_000,
    sessionId?: string,
  ): Promise<JobRecord> {
    return this.json<JobRecord>(`/v1/jobs/${encodeURIComponent(jobId)}/wait`, {
      method: "POST",
      timeoutMs: timeoutMs + 5_000,
      auth: true,
      sessionId,
      body: { timeoutMs },
    });
  }

  async stopJob(jobId: string, sessionId?: string, timeoutMs = 10_000): Promise<JobRecord> {
    return this.json<JobRecord>(`/v1/jobs/${encodeURIComponent(jobId)}/stop`, {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
      body: {},
    });
  }

  async statFile(targetPath: string, sessionId?: string, timeoutMs = 5_000): Promise<FileStatResult> {
    return this.json<FileStatResult>("/v1/files/stat", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      query: { path: targetPath },
    });
  }

  async listDir(targetPath: string, sessionId?: string, timeoutMs = 10_000): Promise<FileListResult> {
    return this.json<FileListResult>("/v1/files/list", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      query: { path: targetPath },
    });
  }

  async readFile(
    request: FileReadRequest,
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<FileReadResult> {
    return this.json<FileReadResult>("/v1/files/read", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      query: {
        path: request.path,
        offset: request.offset,
        limit: request.limit,
        encoding: request.encoding,
      },
    });
  }

  async mkdirRemote(targetPath: string, sessionId?: string, timeoutMs = 5_000): Promise<FileStatResult> {
    return this.json<FileStatResult>("/v1/files/mkdir", {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
      body: { path: targetPath },
    });
  }

  async uploadFile(
    localPath: string,
    remotePath: string,
    sessionId?: string,
    timeoutMs = 120_000,
  ): Promise<FileStatResult> {
    const data = await readFile(localPath);
    return this.json<FileStatResult>("/v1/files/upload", {
      method: "PUT",
      timeoutMs,
      auth: true,
      sessionId,
      query: { path: remotePath },
      rawBody: data,
    });
  }

  async downloadFile(
    remotePath: string,
    localPath: string,
    sessionId?: string,
    timeoutMs = 120_000,
  ): Promise<FileStatResult> {
    const response = await this.request("/v1/files/download", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      query: { path: remotePath },
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    await mkdir(path.dirname(path.resolve(localPath)), { recursive: true });
    await writeFile(localPath, data);
    return {
      path: path.resolve(localPath),
      name: path.basename(localPath),
      type: "file",
      size: data.byteLength,
      mtime: response.headers.get("x-mpc-mtime") ?? new Date().toISOString(),
    };
  }

  async listProcesses(
    query?: string,
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<ProcessListResult> {
    return this.json<ProcessListResult>("/v1/processes", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      query: { query },
    });
  }

  async killProcess(
    request: KillProcessRequest,
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<KillProcessResult> {
    return this.json<KillProcessResult>("/v1/processes/kill", {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
      body: request,
    });
  }

  async display(timeoutMs = 5_000, sessionId?: string): Promise<DisplayInfo> {
    return this.json<DisplayInfo>("/v1/display", {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
    });
  }

  async input(
    request: InputRequest,
    timeoutMs = 15_000,
    sessionId?: string,
  ): Promise<InputResult> {
    return this.json<InputResult>("/v1/input", {
      method: "POST",
      timeoutMs,
      auth: true,
      sessionId,
      body: request,
    });
  }

  private async json<T>(pathname: string, options: RequestOptions): Promise<T> {
    const response = await this.request(pathname, options);
    const payload = (await response.json()) as T & { error?: string };
    if (!response.ok) {
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    return payload;
  }

  private async request(pathname: string, options: RequestOptions): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      return await fetch(deviceUrl(this.host, this.port, withQuery(pathname, options.query)), {
        method: options.method,
        headers: {
          ...(options.auth ? { authorization: `Bearer ${this.token}` } : {}),
          ...(options.body ? { "content-type": "application/json" } : {}),
          ...(options.rawBody ? { "content-type": "application/octet-stream" } : {}),
          ...(options.sessionId ? { [CONTROL_SESSION_HEADER]: options.sessionId } : {}),
        },
        body: options.rawBody
          ? new Uint8Array(options.rawBody)
          : options.body
            ? JSON.stringify(options.body)
            : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
