import { createSocket, type Socket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Bonjour } from "bonjour-service";
import { isAuthorized } from "./auth.js";
import { runCommand } from "./command.js";
import {
  ControlSessionError,
  ControlSessionStore,
  SerialQueue,
  missingSessionError,
  readSessionId,
  unknownSessionError,
} from "./control-session.js";
import { inspectDesktop } from "./desktop.js";
import { collectDeviceInfo } from "./device-info.js";
import { getDisplayInfo } from "./display.js";
import {
  globFiles,
  grepFiles,
  listDirectory,
  makeDirectory,
  openDownload,
  readFileChunk,
  statPath,
  writeFileContent,
  writeUploadedFile,
} from "./files.js";
import { performInput } from "./input.js";
import { JobStore } from "./jobs.js";
import { preferredLanAddress } from "./net.js";
import {
  createPendingPair,
  isPendingFresh,
  isPrivateAddress,
  memoryPairingStore,
  memoryPendingStore,
  normalizeAddress,
  promptFirstConnection,
  type PairingNotifier,
  type PairingPeer,
  type PairingStore,
  type PendingPairStore,
} from "./pairing.js";
import { killProcess, listProcesses } from "./processes.js";
import {
  artifactsWorkspace,
  discoverWorkspace,
  ensureWorkspace,
  inspectWorkspace,
  occupancyWorkspace,
  prepareWorkspace,
} from "./workspace.js";
import {
  BEACON_MAGIC,
  DEFAULT_BEACON_PORT,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_FILE_TRANSFER_BYTES,
  MAX_JSON_BODY_BYTES,
  SERVICE_TYPE,
  type AccessMode,
  type AgentOptions,
  type BeaconPayload,
  type ControlSession,
  type CreateControlSessionRequest,
  type CreateControlSessionResult,
  type DesktopInspectRequest,
  type EndControlSessionResult,
  type ExecRequest,
  type ExecResult,
  type FileGlobRequest,
  type FileGrepRequest,
  type FileMkdirRequest,
  type FileReadRequest,
  type FileWriteRequest,
  type InputRequest,
  type JobLogsRequest,
  type JobStdinRequest,
  type KillProcessRequest,
  type ListControlSessionsResult,
  type PairPendingResult,
  type PairRequest,
  type PairResult,
  type PendingPair,
  type ShellCdRequest,
  type ShellEnvRequest,
  type StartJobRequest,
  type WaitJobRequest,
  type WorkspaceArtifactsRequest,
  type WorkspaceDiscoverRequest,
  type WorkspaceEnsureRequest,
  type WorkspaceInspectRequest,
  type WorkspaceOccupancyRequest,
  type WorkspacePrepareRequest,
} from "./protocol.js";
import { captureScreenshot } from "./screenshot.js";
import { SessionContextStore } from "./session-context.js";

export interface StartAgentOptions extends AgentOptions {
  pairingStore?: PairingStore;
  pendingStore?: PendingPairStore;
  accessMode?: AccessMode;
  getAccessMode?: () => Promise<AccessMode> | AccessMode;
  onFirstPair?: PairingNotifier;
  dataDir?: string;
}

export interface RunningAgent {
  port: number;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req, MAX_JSON_BODY_BYTES);
  if (body.byteLength === 0) {
    return {};
  }
  return JSON.parse(body.toString("utf8"));
}

function queryValue(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)?.trim();
  return value || undefined;
}

function queryInt(url: URL, name: string): number | undefined {
  const raw = queryValue(url, name);
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function requireQuery(url: URL, name: string): string {
  const value = queryValue(url, name);
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function readFileEncoding(url: URL): FileReadRequest["encoding"] {
  const encoding = queryValue(url, "encoding");
  if (encoding === "utf8" || encoding === "base64") {
    return encoding;
  }
  return undefined;
}

function matchJobPath(
  pathname: string,
): { jobId: string; action?: "logs" | "stop" | "wait" | "stdin" } | undefined {
  const match = pathname.match(/^\/v1\/jobs\/([^/]+)(?:\/(logs|stop|wait|stdin))?$/);
  if (!match?.[1]) {
    return undefined;
  }
  return {
    jobId: decodeURIComponent(match[1]),
    action: match[2] as "logs" | "stop" | "wait" | "stdin" | undefined,
  };
}

async function handleJobRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  jobs: JobStore,
  sessions: ControlSessionStore,
  contexts: SessionContextStore,
): Promise<boolean> {
  if (req.method === "POST" && url.pathname === "/v1/jobs") {
    const body = (await readJson(req)) as StartJobRequest;
    const sessionId = requireSession(sessions, req, body, url);
    sendJson(res, 200, await jobs.start(contexts.apply(sessionId, body), sessionId));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/jobs") {
    const sessionId = requireSession(sessions, req, undefined, url);
    sendJson(res, 200, jobs.list(sessionId));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/jobs/events") {
    const sessionId = requireSession(sessions, req, undefined, url);
    sendJson(res, 200, jobs.drainEvents(sessionId));
    return true;
  }

  const jobPath = matchJobPath(url.pathname);
  if (!jobPath) {
    return false;
  }

  const sessionId = requireSession(sessions, req, undefined, url);
  if (req.method === "GET" && !jobPath.action) {
    sendJson(res, 200, await jobs.inspect(jobPath.jobId, sessionId));
    return true;
  }
  if (req.method === "GET" && jobPath.action === "logs") {
    const logsRequest: JobLogsRequest = {
      stream: queryValue(url, "stream") as JobLogsRequest["stream"],
      offset: queryInt(url, "offset"),
      limit: queryInt(url, "limit"),
      tailBytes: queryInt(url, "tailBytes"),
    };
    sendJson(res, 200, await jobs.logs(jobPath.jobId, logsRequest, sessionId));
    return true;
  }
  if (req.method === "POST" && jobPath.action === "wait") {
    const body = (await readJson(req)) as WaitJobRequest;
    sendJson(res, 200, await jobs.wait(jobPath.jobId, body.timeoutMs, sessionId));
    return true;
  }
  if (req.method === "POST" && jobPath.action === "stop") {
    sendJson(res, 200, await jobs.stop(jobPath.jobId, sessionId));
    return true;
  }
  if (req.method === "POST" && jobPath.action === "stdin") {
    const body = (await readJson(req)) as JobStdinRequest;
    sendJson(res, 200, await jobs.writeStdin(jobPath.jobId, body, sessionId));
    return true;
  }
  return false;
}

async function handleFileRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessions: ControlSessionStore,
  contexts: SessionContextStore,
): Promise<boolean> {
  if (req.method === "GET" && url.pathname === "/v1/files/stat") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    sendJson(res, 200, await statPath(requireQuery(url, "path"), cwd));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/files/list") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    sendJson(res, 200, await listDirectory(requireQuery(url, "path"), cwd));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/files/read") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    const request: FileReadRequest = {
      path: requireQuery(url, "path"),
      offset: queryInt(url, "offset"),
      limit: queryInt(url, "limit"),
      encoding: readFileEncoding(url),
    };
    sendJson(res, 200, await readFileChunk(request, cwd));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/files/glob") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    const request: FileGlobRequest = {
      path: queryValue(url, "path"),
      pattern: requireQuery(url, "pattern"),
      limit: queryInt(url, "limit"),
    };
    sendJson(res, 200, await globFiles(request, cwd));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/files/grep") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    const request: FileGrepRequest = {
      path: queryValue(url, "path"),
      pattern: requireQuery(url, "pattern"),
      glob: queryValue(url, "glob"),
      regex: queryValue(url, "regex") === "true",
      ignoreCase: queryValue(url, "ignoreCase") === "true",
      limit: queryInt(url, "limit"),
    };
    sendJson(res, 200, await grepFiles(request, cwd));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/v1/files/mkdir") {
    const body = (await readJson(req)) as FileMkdirRequest;
    const cwd = requireSessionCwd(sessions, contexts, req, url, body);
    sendJson(res, 200, await makeDirectory(body.path, cwd));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/v1/files/write") {
    const body = (await readJson(req)) as FileWriteRequest;
    const cwd = requireSessionCwd(sessions, contexts, req, url, body);
    sendJson(res, 200, await writeFileContent(body, cwd));
    return true;
  }

  if (req.method === "PUT" && url.pathname === "/v1/files/upload") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    const uploaded = await writeUploadedFile(
      requireQuery(url, "path"),
      await readBody(req, MAX_FILE_TRANSFER_BYTES),
      cwd,
    );
    sendJson(res, 200, uploaded);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/v1/files/download") {
    const cwd = requireSessionCwd(sessions, contexts, req, url);
    const download = await openDownload(requireQuery(url, "path"), cwd);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": download.stat.size,
      "x-mpc-path": encodeURIComponent(download.stat.path),
      "x-mpc-mtime": download.stat.mtime,
    });
    await pipeline(download.stream, res);
    return true;
  }

  return false;
}

async function handleProcessRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessions: ControlSessionStore,
): Promise<boolean> {
  if (req.method === "GET" && url.pathname === "/v1/processes") {
    requireSession(sessions, req, undefined, url);
    sendJson(res, 200, { processes: await listProcesses(queryValue(url, "query")) });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/v1/processes/kill") {
    const body = (await readJson(req)) as KillProcessRequest;
    requireSession(sessions, req, body, url);
    sendJson(res, 200, await killProcess(body));
    return true;
  }

  return false;
}

async function handleWorkspaceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessions: ControlSessionStore,
  contexts: SessionContextStore,
  jobs: JobStore,
): Promise<boolean> {
  if (req.method !== "POST" || !url.pathname.startsWith("/v1/workspace/")) {
    return false;
  }
  const body = await readJson(req);
  const cwd = requireSessionCwd(sessions, contexts, req, url, body);
  const handlers: Record<string, () => Promise<unknown>> = {
    "/v1/workspace/discover": () => discoverWorkspace(body as WorkspaceDiscoverRequest, cwd),
    "/v1/workspace/inspect": () => inspectWorkspace(body as WorkspaceInspectRequest, cwd),
    "/v1/workspace/ensure": () => ensureWorkspace(body as WorkspaceEnsureRequest, cwd),
    "/v1/workspace/artifacts": () => artifactsWorkspace(body as WorkspaceArtifactsRequest, cwd),
    "/v1/workspace/occupancy": () =>
      occupancyWorkspace(body as WorkspaceOccupancyRequest, jobs.list().jobs, cwd),
    "/v1/workspace/prepare": () =>
      prepareWorkspace(body as WorkspacePrepareRequest, jobs.list().jobs, cwd),
  };
  const handler = handlers[url.pathname];
  if (!handler) {
    return false;
  }
  sendJson(res, 200, await handler());
  return true;
}

function startBeacon(beaconPort: number, payload: BeaconPayload): Socket {
  const socket = createSocket("udp4");
  const sendBeacon = () => {
    const message = Buffer.from(JSON.stringify(payload));
    socket.send(message, beaconPort, "255.255.255.255");
  };
  socket.bind(() => {
    socket.setBroadcast(true);
    sendBeacon();
  });
  const timer = setInterval(sendBeacon, 2_000);
  timer.unref();
  socket.on("close", () => clearInterval(timer));
  return socket;
}

function listen(server: ReturnType<typeof createServer>, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind agent port"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function readCreateControlRequest(body: unknown): CreateControlSessionRequest {
  if (!body || typeof body !== "object") {
    return {};
  }
  const value = body as Partial<CreateControlSessionRequest>;
  return {
    controllerId: typeof value.controllerId === "string" ? value.controllerId.trim() : undefined,
    controllerName:
      typeof value.controllerName === "string" ? value.controllerName.trim() : undefined,
  };
}

function requireSession(
  sessions: ControlSessionStore,
  req: IncomingMessage,
  body?: unknown,
  url?: URL,
): string {
  const sessionId = readSessionId(req.headers, body, url?.searchParams.get("sessionId"));
  if (!sessionId) {
    throw missingSessionError();
  }
  sessions.require(sessionId);
  return sessionId;
}

function requireSessionCwd(
  sessions: ControlSessionStore,
  contexts: SessionContextStore,
  req: IncomingMessage,
  url: URL,
  body?: unknown,
): string {
  return contexts.get(requireSession(sessions, req, body, url)).cwd;
}

function builtinExecResult(request: ExecRequest, cwd: string): ExecResult {
  return {
    command: request.command,
    args: request.args ?? [],
    cwd,
    shell: request.shell ?? !(request.args && request.args.length > 0),
    timeoutMs: request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    durationMs: 0,
    timedOut: false,
    truncated: false,
  };
}

function summarizeSessionJobs(
  sessions: ControlSession[],
  jobs: JobStore,
  inputSessionId: string | null,
): ListControlSessionsResult {
  const occupancyJobs = jobs.list().jobs;
  return {
    sessions: sessions.map((session) => {
      const sessionJobs = occupancyJobs.filter((job) => job.sessionId === session.sessionId);
      return {
        ...session,
        jobCount: sessionJobs.length,
        runningJobs: sessionJobs.filter((job) => job.status === "running").length,
      };
    }),
    inputSessionId,
    jobs: occupancyJobs.map((job) => ({
      jobId: job.jobId,
      sessionId: job.sessionId,
      command: job.command,
      status: job.status,
      pid: job.pid,
    })),
  };
}

function readPairRequest(body: unknown): PairRequest {
  const value = body as Partial<PairRequest>;
  const deviceId = typeof value.deviceId === "string" ? value.deviceId.trim() : "";
  const deviceName = typeof value.deviceName === "string" ? value.deviceName.trim() : "";
  if (!deviceId || !deviceName) {
    throw new Error("deviceId and deviceName are required");
  }
  return { deviceId, deviceName };
}

function pairSuccess(options: StartAgentOptions): PairResult {
  return {
    ok: true,
    token: options.token,
    deviceId: options.deviceId,
    deviceName: options.deviceName,
  };
}

function pairPending(options: StartAgentOptions, code: string): PairPendingResult {
  return {
    ok: false,
    pending: true,
    error: "pairing confirmation required",
    code,
    deviceId: options.deviceId,
    deviceName: options.deviceName,
  };
}

async function resolveAccessMode(options: StartAgentOptions): Promise<AccessMode> {
  if (options.getAccessMode) {
    return options.getAccessMode();
  }
  return options.accessMode ?? "all";
}

function incomingPeer(request: PairRequest, address: string | undefined, code?: string): PairingPeer {
  return {
    id: request.deviceId,
    name: request.deviceName,
    address,
    code,
    role: "incoming",
  };
}

async function pendingPairFor(
  request: PairRequest,
  address: string | undefined,
  pendingStore: PendingPairStore,
  onFirstPair: PairingNotifier,
): Promise<PendingPair> {
  const existing = await pendingStore.getByDevice(request.deviceId);
  if (existing && isPendingFresh(existing)) {
    return existing;
  }
  const pending = createPendingPair(request, address);
  await pendingStore.upsert(pending);
  await onFirstPair(incomingPeer(request, address, pending.code));
  return pending;
}

async function handlePair(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartAgentOptions,
  pairingStore: PairingStore,
  pendingStore: PendingPairStore,
  onFirstPair: PairingNotifier,
): Promise<void> {
  const remoteAddress = req.socket.remoteAddress;
  if (!isPrivateAddress(remoteAddress)) {
    sendJson(res, 403, { error: "pairing is limited to the local network" });
    return;
  }

  const pairRequest = readPairRequest(await readJson(req));
  const address = normalizeAddress(remoteAddress);
  if (pairRequest.deviceId === options.deviceId) {
    sendJson(res, 200, pairSuccess(options));
    return;
  }
  if (await pairingStore.isPaired(pairRequest.deviceId)) {
    sendJson(res, 200, pairSuccess(options));
    return;
  }

  if ((await resolveAccessMode(options)) === "all") {
    await pairingStore.remember(pairRequest.deviceId);
    await onFirstPair(incomingPeer(pairRequest, address));
    sendJson(res, 200, pairSuccess(options));
    return;
  }

  const pending = await pendingPairFor(pairRequest, address, pendingStore, onFirstPair);
  sendJson(res, 403, pairPending(options, pending.code));
}

export async function startAgent(options: StartAgentOptions): Promise<RunningAgent> {
  const host = options.host ?? "0.0.0.0";
  const advertise = options.advertise ?? true;
  const beaconPort = options.beaconPort ?? DEFAULT_BEACON_PORT;
  const pairingStore = options.pairingStore ?? memoryPairingStore();
  const pendingStore = options.pendingStore ?? memoryPendingStore();
  const onFirstPair = options.onFirstPair ?? ((peer) => promptFirstConnection(peer));
  const sessions = new ControlSessionStore(options.deviceId);
  const contexts = new SessionContextStore();
  const inputQueue = new SerialQueue();
  const jobs = new JobStore(options.dataDir ? path.join(options.dataDir, "jobs") : undefined);

  async function reapSessions(): Promise<void> {
    for (const sessionId of sessions.takeExpired()) {
      contexts.forget(sessionId);
      await jobs.stopSession(sessionId);
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/pair") {
        await handlePair(req, res, options, pairingStore, pendingStore, onFirstPair);
        return;
      }

      if (!isAuthorized(req.headers, options.token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port ?? 0;

      if (req.method === "GET" && url.pathname === "/v1/info") {
        sendJson(
          res,
          200,
          collectDeviceInfo({
            deviceId: options.deviceId,
            deviceName: options.deviceName,
            port,
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/control/sessions") {
        await reapSessions();
        const request = readCreateControlRequest(await readJson(req));
        const created = sessions.create({
          id: request.controllerId,
          name: request.controllerName,
        });
        contexts.ensure(created.sessionId);
        const result: CreateControlSessionResult = {
          ok: true,
          sessionId: created.sessionId,
          deviceId: options.deviceId,
          deviceName: options.deviceName,
          createdAt: created.createdAt,
        };
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/control/sessions") {
        await reapSessions();
        sendJson(res, 200, summarizeSessionJobs(sessions.list(), jobs, sessions.inputHolder()));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/control/end") {
        const body = (await readJson(req)) as { sessionId?: string };
        const sessionId = readSessionId(req.headers, body);
        if (!sessionId) {
          throw missingSessionError();
        }
        if (!sessions.end(sessionId)) {
          throw unknownSessionError(sessionId);
        }
        contexts.forget(sessionId);
        await jobs.stopSession(sessionId);
        const result: EndControlSessionResult = { ok: true, sessionId };
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/shell") {
        const sessionId = requireSession(sessions, req, undefined, url);
        sendJson(res, 200, contexts.get(sessionId));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/shell/cd") {
        const body = (await readJson(req)) as ShellCdRequest;
        const sessionId = requireSession(sessions, req, body, url);
        sendJson(res, 200, await contexts.cd(sessionId, body.path));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/shell/env") {
        const body = (await readJson(req)) as ShellEnvRequest;
        const sessionId = requireSession(sessions, req, body, url);
        sendJson(res, 200, contexts.setEnv(sessionId, body.env, body.unset));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/screenshot") {
        requireSession(sessions, req);
        const shot = await captureScreenshot();
        sendJson(res, 200, shot);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/desktop/inspect") {
        const body = (await readJson(req)) as DesktopInspectRequest;
        const sessionId = requireSession(sessions, req, body, url);
        sendJson(res, 200, await inspectDesktop(body, sessionId));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/exec") {
        const body = (await readJson(req)) as ExecRequest;
        const sessionId = requireSession(sessions, req, body);
        const builtin = await contexts.applyBuiltins(sessionId, body);
        if (builtin) {
          sendJson(res, 200, builtinExecResult(body, builtin.cwd));
          return;
        }
        const result = await runCommand(contexts.apply(sessionId, body));
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/display") {
        requireSession(sessions, req);
        sendJson(res, 200, await getDisplayInfo());
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/input") {
        const body = (await readJson(req)) as InputRequest;
        const sessionId = requireSession(sessions, req, body);
        sessions.claimInput(sessionId);
        sendJson(res, 200, await inputQueue.run(() => performInput(body, sessionId)));
        return;
      }

      if (await handleJobRoutes(req, res, url, jobs, sessions, contexts)) {
        return;
      }
      if (await handleFileRoutes(req, res, url, sessions, contexts)) {
        return;
      }
      if (await handleProcessRoutes(req, res, url, sessions)) {
        return;
      }
      if (await handleWorkspaceRoutes(req, res, url, sessions, contexts, jobs)) {
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof ControlSessionError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  const port = await listen(server, options.port ?? 0, host);

  let bonjour: Bonjour | undefined;
  let beacon: Socket | undefined;

  if (advertise) {
    const info = collectDeviceInfo({
      deviceId: options.deviceId,
      deviceName: options.deviceName,
      port,
    });
    bonjour = new Bonjour();
    bonjour.publish({
      name: `${options.deviceName}-${options.deviceId.slice(0, 8)}`,
      type: SERVICE_TYPE,
      port,
      txt: {
        id: options.deviceId,
        name: options.deviceName,
        platform: info.platform,
        arch: info.arch,
        hostname: info.hostname,
        version: info.agentVersion,
      },
    });

    beacon = startBeacon(beaconPort, {
      magic: BEACON_MAGIC,
      id: options.deviceId,
      name: options.deviceName,
      port,
      platform: info.platform,
      arch: info.arch,
      hostname: info.hostname,
    });
  }

  console.error(
    `peer listening on ${preferredLanAddress()}:${port} (${options.deviceName}); can control others and be controlled`,
  );

  return {
    port,
    close: async () => {
      await jobs.close();
      beacon?.close();
      bonjour?.unpublishAll();
      bonjour?.destroy();
      await closeServer(server);
    },
  };
}
