import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CONTROL_SESSION_HEADER } from "./control-session.js";
import { deviceUrl } from "./net.js";
import {
  DEFAULT_WORKSPACE_ENSURE_TIMEOUT_MS,
  DEFAULT_WORKSPACE_PREPARE_TIMEOUT_MS,
  type CreateControlSessionResult,
  type DesktopInspectRequest,
  type DesktopInspectResult,
  type DeviceInfo,
  type DisplayInfo,
  type EndControlSessionResult,
  type ExecRequest,
  type ExecResult,
  type FileGlobRequest,
  type FileGlobResult,
  type FileGrepRequest,
  type FileGrepResult,
  type FileListResult,
  type FileReadRequest,
  type FileReadResult,
  type FileStatResult,
  type FileWriteRequest,
  type InputRequest,
  type InputResult,
  type JobEventsResult,
  type JobListResult,
  type JobLogsRequest,
  type JobLogsResult,
  type JobRecord,
  type JobStdinRequest,
  type JobStdinResult,
  type KillProcessRequest,
  type KillProcessResult,
  type ListControlSessionsResult,
  type PairPendingResult,
  type PairResult,
  type ProcessListResult,
  type ScreenshotResult,
  type ShellContext,
  type StartJobRequest,
  type WaitJobResult,
  type WorkspaceArtifactsRequest,
  type WorkspaceArtifactsResult,
  type WorkspaceDiscoverRequest,
  type WorkspaceDiscoverResult,
  type WorkspaceEnsureRequest,
  type WorkspaceEnsureResult,
  type WorkspaceInspectRequest,
  type WorkspaceInspectResult,
  type WorkspaceOccupancyRequest,
  type WorkspaceOccupancyResult,
  type WorkspacePrepareRequest,
  type WorkspacePrepareResult,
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

function jobPath(jobId: string, action?: "logs" | "wait" | "stop" | "stdin"): string {
  const encoded = `/v1/jobs/${encodeURIComponent(jobId)}`;
  return action ? `${encoded}/${action}` : encoded;
}

function queryFlag(value: boolean | undefined): "true" | undefined {
  return value ? "true" : undefined;
}

function requestBody(options: RequestOptions): BodyInit | undefined {
  if (options.rawBody) {
    return new Uint8Array(options.rawBody);
  }
  if (options.body) {
    return JSON.stringify(options.body);
  }
  return undefined;
}

async function readErrorMessage(response: Response): Promise<string> {
  const payload = (await response.json()) as { error?: string };
  return payload.error || `HTTP ${response.status}`;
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
    return this.sessionJson<JobRecord>("/v1/jobs", sessionId, timeoutMs, {
      method: "POST",
      body: request,
    });
  }

  async listJobs(sessionId?: string, timeoutMs = 5_000): Promise<JobListResult> {
    return this.sessionJson<JobListResult>("/v1/jobs", sessionId, timeoutMs);
  }

  async getJob(jobId: string, sessionId?: string, timeoutMs = 5_000): Promise<JobRecord> {
    return this.sessionJson<JobRecord>(jobPath(jobId), sessionId, timeoutMs);
  }

  async jobLogs(
    jobId: string,
    request: JobLogsRequest = {},
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<JobLogsResult> {
    return this.sessionJson<JobLogsResult>(jobPath(jobId, "logs"), sessionId, timeoutMs, {
      query: {
        stream: request.stream,
        offset: request.offset,
        limit: request.limit,
        tailBytes: request.tailBytes,
      },
    });
  }

  async waitJob(jobId: string, timeoutMs = 20_000, sessionId?: string): Promise<WaitJobResult> {
    return this.sessionJson<WaitJobResult>(jobPath(jobId, "wait"), sessionId, timeoutMs + 5_000, {
      method: "POST",
      body: { timeoutMs },
    });
  }

  async stopJob(jobId: string, sessionId?: string, timeoutMs = 10_000): Promise<JobRecord> {
    return this.sessionJson<JobRecord>(jobPath(jobId, "stop"), sessionId, timeoutMs, {
      method: "POST",
      body: {},
    });
  }

  async jobStdin(
    jobId: string,
    request: JobStdinRequest,
    sessionId?: string,
    timeoutMs = 5_000,
  ): Promise<JobStdinResult> {
    return this.sessionJson<JobStdinResult>(jobPath(jobId, "stdin"), sessionId, timeoutMs, {
      method: "POST",
      body: request,
    });
  }

  async jobEvents(sessionId?: string, timeoutMs = 5_000): Promise<JobEventsResult> {
    return this.sessionJson<JobEventsResult>("/v1/jobs/events", sessionId, timeoutMs);
  }

  async shellStatus(sessionId?: string, timeoutMs = 5_000): Promise<ShellContext> {
    return this.sessionJson<ShellContext>("/v1/shell", sessionId, timeoutMs);
  }

  async shellCd(targetPath: string, sessionId?: string, timeoutMs = 5_000): Promise<ShellContext> {
    return this.sessionJson<ShellContext>("/v1/shell/cd", sessionId, timeoutMs, {
      method: "POST",
      body: { path: targetPath },
    });
  }

  async shellEnv(
    env?: Record<string, string>,
    unset?: string[],
    sessionId?: string,
    timeoutMs = 5_000,
  ): Promise<ShellContext> {
    return this.sessionJson<ShellContext>("/v1/shell/env", sessionId, timeoutMs, {
      method: "POST",
      body: { env, unset },
    });
  }

  async statFile(targetPath: string, sessionId?: string, timeoutMs = 5_000): Promise<FileStatResult> {
    return this.sessionJson<FileStatResult>("/v1/files/stat", sessionId, timeoutMs, {
      query: { path: targetPath },
    });
  }

  async listDir(targetPath: string, sessionId?: string, timeoutMs = 10_000): Promise<FileListResult> {
    return this.sessionJson<FileListResult>("/v1/files/list", sessionId, timeoutMs, {
      query: { path: targetPath },
    });
  }

  async readFile(
    request: FileReadRequest,
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<FileReadResult> {
    return this.sessionJson<FileReadResult>("/v1/files/read", sessionId, timeoutMs, {
      query: {
        path: request.path,
        offset: request.offset,
        limit: request.limit,
        encoding: request.encoding,
      },
    });
  }

  async mkdirRemote(targetPath: string, sessionId?: string, timeoutMs = 5_000): Promise<FileStatResult> {
    return this.sessionJson<FileStatResult>("/v1/files/mkdir", sessionId, timeoutMs, {
      method: "POST",
      body: { path: targetPath },
    });
  }

  async writeFile(
    request: FileWriteRequest,
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<FileStatResult> {
    return this.sessionJson<FileStatResult>("/v1/files/write", sessionId, timeoutMs, {
      method: "POST",
      body: request,
    });
  }

  async globFiles(
    request: FileGlobRequest,
    sessionId?: string,
    timeoutMs = 20_000,
  ): Promise<FileGlobResult> {
    return this.sessionJson<FileGlobResult>("/v1/files/glob", sessionId, timeoutMs, {
      query: {
        path: request.path,
        pattern: request.pattern,
        limit: request.limit,
      },
    });
  }

  async grepFiles(
    request: FileGrepRequest,
    sessionId?: string,
    timeoutMs = 20_000,
  ): Promise<FileGrepResult> {
    return this.sessionJson<FileGrepResult>("/v1/files/grep", sessionId, timeoutMs, {
      query: {
        path: request.path,
        pattern: request.pattern,
        glob: request.glob,
        regex: queryFlag(request.regex),
        ignoreCase: queryFlag(request.ignoreCase),
        limit: request.limit,
      },
    });
  }

  async inspectDesktop(
    request: DesktopInspectRequest = {},
    sessionId?: string,
    timeoutMs = 25_000,
  ): Promise<DesktopInspectResult> {
    return this.sessionJson<DesktopInspectResult>("/v1/desktop/inspect", sessionId, timeoutMs, {
      method: "POST",
      body: request,
    });
  }

  async uploadFile(
    localPath: string,
    remotePath: string,
    sessionId?: string,
    timeoutMs = 120_000,
  ): Promise<FileStatResult> {
    return this.sessionJson<FileStatResult>("/v1/files/upload", sessionId, timeoutMs, {
      method: "PUT",
      query: { path: remotePath },
      rawBody: await readFile(localPath),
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
      throw new Error(await readErrorMessage(response));
    }
    const data = Buffer.from(await response.arrayBuffer());
    const resolved = path.resolve(localPath);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(localPath, data);
    return {
      path: resolved,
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
    return this.sessionJson<ProcessListResult>("/v1/processes", sessionId, timeoutMs, {
      query: { query },
    });
  }

  async killProcess(
    request: KillProcessRequest,
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<KillProcessResult> {
    return this.sessionJson<KillProcessResult>("/v1/processes/kill", sessionId, timeoutMs, {
      method: "POST",
      body: request,
    });
  }

  async discoverWorkspace(
    request: WorkspaceDiscoverRequest = {},
    sessionId?: string,
    timeoutMs = 90_000,
  ): Promise<WorkspaceDiscoverResult> {
    return this.workspaceJson<WorkspaceDiscoverResult>("discover", request, sessionId, timeoutMs);
  }

  async inspectWorkspace(
    request: WorkspaceInspectRequest,
    sessionId?: string,
    timeoutMs = 30_000,
  ): Promise<WorkspaceInspectResult> {
    return this.workspaceJson<WorkspaceInspectResult>("inspect", request, sessionId, timeoutMs);
  }

  async ensureWorkspace(
    request: WorkspaceEnsureRequest,
    sessionId?: string,
    timeoutMs = DEFAULT_WORKSPACE_ENSURE_TIMEOUT_MS,
  ): Promise<WorkspaceEnsureResult> {
    return this.workspaceJson<WorkspaceEnsureResult>("ensure", request, sessionId, timeoutMs);
  }

  async artifactsWorkspace(
    request: WorkspaceArtifactsRequest,
    sessionId?: string,
    timeoutMs = 60_000,
  ): Promise<WorkspaceArtifactsResult> {
    return this.workspaceJson<WorkspaceArtifactsResult>("artifacts", request, sessionId, timeoutMs);
  }

  async occupancyWorkspace(
    request: WorkspaceOccupancyRequest = {},
    sessionId?: string,
    timeoutMs = 20_000,
  ): Promise<WorkspaceOccupancyResult> {
    return this.workspaceJson<WorkspaceOccupancyResult>("occupancy", request, sessionId, timeoutMs);
  }

  async prepareWorkspace(
    request: WorkspacePrepareRequest,
    sessionId?: string,
    timeoutMs = DEFAULT_WORKSPACE_PREPARE_TIMEOUT_MS,
  ): Promise<WorkspacePrepareResult> {
    return this.workspaceJson<WorkspacePrepareResult>("prepare", request, sessionId, timeoutMs);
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

  private sessionJson<T>(
    pathname: string,
    sessionId: string | undefined,
    timeoutMs: number,
    options: Partial<RequestOptions> = {},
  ): Promise<T> {
    return this.json<T>(pathname, {
      method: "GET",
      timeoutMs,
      auth: true,
      sessionId,
      ...options,
    });
  }

  private workspaceJson<T>(
    action: "discover" | "inspect" | "ensure" | "artifacts" | "occupancy" | "prepare",
    body: unknown,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<T> {
    return this.sessionJson<T>(`/v1/workspace/${action}`, sessionId, timeoutMs, {
      method: "POST",
      body,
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
        body: requestBody(options),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
