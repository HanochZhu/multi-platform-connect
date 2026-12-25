import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AgentClient } from "./client.js";
import { dataDir } from "./config.js";
import type {
  ExecRequest,
  FileReadRequest,
  JobLogsRequest,
  KillProcessRequest,
} from "./protocol.js";
import { downloadPath, uploadPath } from "./transfer.js";

export interface ShellRequest {
  id?: string | number;
  op: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  shell?: boolean;
  timeoutMs?: number;
  jobId?: string;
  stream?: JobLogsRequest["stream"];
  offset?: number;
  limit?: number;
  tailBytes?: number;
  tail?: number;
  path?: string;
  encoding?: FileReadRequest["encoding"];
  localPath?: string;
  remotePath?: string;
  query?: string;
  pid?: number;
  tree?: boolean;
  force?: boolean;
  data?: string;
  end?: boolean;
  content?: string;
  pattern?: string;
  glob?: string;
  regex?: boolean;
  ignoreCase?: boolean;
}

export interface ShellResponse {
  id?: string | number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface ShellHandle {
  deviceId: string;
  sessionId: string;
  socketPath: string;
  close: () => Promise<void>;
}

export interface ShellMeta {
  deviceId: string;
  name: string;
  platform: string;
  sessionId: string;
  socketPath: string;
}

function safeDeviceId(deviceId: string): string {
  return deviceId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function shellSocketPath(deviceId: string): string {
  const digest = createHash("sha1").update(deviceId).digest("hex").slice(0, 12);
  const user = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\mpc-shell-${user}-${digest}`;
  }
  return path.join(os.tmpdir(), `mpc-shell-${user}-${digest}.sock`);
}

function shellPidPath(deviceId: string): string {
  return path.join(dataDir(), `shell-${safeDeviceId(deviceId)}.pid`);
}

function shellMetaPath(deviceId: string): string {
  return path.join(dataDir(), `shell-${safeDeviceId(deviceId)}.json`);
}

export async function readShellMeta(deviceId: string): Promise<ShellMeta | undefined> {
  try {
    return JSON.parse(await readFile(shellMetaPath(deviceId), "utf8")) as ShellMeta;
  } catch {
    return undefined;
  }
}

async function removeIfPresent(filePath: string): Promise<void> {
  await unlink(filePath).catch(() => undefined);
}

function writeLine(socket: Socket, payload: unknown): void {
  socket.write(`${JSON.stringify(payload)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireText(value: string | undefined, field: string): string {
  if (!value) {
    throw new Error(`${field} is required`);
  }
  return value;
}

function requireCommand(command: string | undefined): string {
  if (!command?.trim()) {
    throw new Error("command is required");
  }
  return command;
}

function commandRequest(request: ShellRequest): ExecRequest {
  return {
    command: requireCommand(request.command),
    args: request.args,
    cwd: request.cwd,
    env: request.env,
    shell: request.shell,
    timeoutMs: request.timeoutMs,
  };
}

async function readJsonLine(socket: Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    function cleanup(): void {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    }
    function onData(chunk: Buffer): void {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      cleanup();
      resolve(buffer.slice(0, newline));
    }
    function onError(error: Error): void {
      cleanup();
      reject(error);
    }
    function onClose(): void {
      cleanup();
      reject(new Error("mpc shell closed the connection"));
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("mpc shell timed out"));
    }, timeoutMs);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

export async function dispatchShellRequest(
  client: AgentClient,
  sessionId: string,
  request: ShellRequest,
): Promise<unknown> {
  switch (request.op) {
    case "ping":
      return { sessionId };
    case "exec":
      return client.exec(commandRequest(request), undefined, sessionId);
    case "job.start":
      return client.startJob(commandRequest(request), sessionId);
    case "job.list":
      return client.listJobs(sessionId);
    case "job.status":
      return client.getJob(requireText(request.jobId, "jobId"), sessionId);
    case "job.logs":
      return client.jobLogs(
        requireText(request.jobId, "jobId"),
        {
          stream: request.stream,
          offset: request.offset,
          limit: request.limit,
          tailBytes: request.tailBytes ?? request.tail,
        },
        sessionId,
      );
    case "job.wait":
      return client.waitJob(
        requireText(request.jobId, "jobId"),
        request.timeoutMs ?? 20_000,
        sessionId,
      );
    case "job.stop":
      return client.stopJob(requireText(request.jobId, "jobId"), sessionId);
    case "job.stdin":
      return client.jobStdin(
        requireText(request.jobId, "jobId"),
        {
          data: requireText(request.data, "data"),
          encoding: request.encoding,
          end: request.end,
        },
        sessionId,
      );
    case "job.events":
      return client.jobEvents(sessionId);
    case "shell.status":
      return client.shellStatus(sessionId);
    case "shell.cd":
      return client.shellCd(requireText(request.path, "path"), sessionId);
    case "write":
      return client.writeFile(
        {
          path: requireText(request.path, "path"),
          content: requireText(request.content, "content"),
          encoding: request.encoding,
        },
        sessionId,
      );
    case "glob":
      return client.globFiles(
        {
          path: request.path,
          pattern: requireText(request.pattern, "pattern"),
          limit: request.limit,
        },
        sessionId,
      );
    case "grep":
      return client.grepFiles(
        {
          path: request.path,
          pattern: requireText(request.pattern, "pattern"),
          glob: request.glob,
          regex: request.regex,
          ignoreCase: request.ignoreCase,
          limit: request.limit,
        },
        sessionId,
      );
    case "cat":
      return client.readFile(
        {
          path: requireText(request.path, "path"),
          offset: request.offset,
          limit: request.limit,
          encoding: request.encoding,
        },
        sessionId,
      );
    case "ls":
      return client.listDir(requireText(request.path, "path"), sessionId);
    case "put":
      if (!request.localPath || !request.remotePath) {
        throw new Error("localPath and remotePath are required");
      }
      return uploadPath(client, sessionId, request.localPath, request.remotePath);
    case "get":
      if (!request.remotePath || !request.localPath) {
        throw new Error("remotePath and localPath are required");
      }
      return downloadPath(client, sessionId, request.remotePath, request.localPath);
    case "ps":
      return client.listProcesses(request.query, sessionId);
    case "kill": {
      if (!request.pid) {
        throw new Error("pid is required");
      }
      const killRequest: KillProcessRequest = {
        pid: request.pid,
        tree: request.tree,
        force: request.force,
      };
      return client.killProcess(killRequest, sessionId);
    }
    case "screenshot":
      return client.screenshot(20_000, sessionId);
    default:
      throw new Error(`Unknown shell op "${request.op}"`);
  }
}

async function handleSocket(
  socket: Socket,
  client: AgentClient,
  sessionId: string,
): Promise<void> {
  const lines = createInterface({ input: socket });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let request: ShellRequest;
    try {
      request = JSON.parse(trimmed) as ShellRequest;
    } catch {
      writeLine(socket, { ok: false, error: "invalid JSON" } satisfies ShellResponse);
      continue;
    }
    try {
      const result = await dispatchShellRequest(client, sessionId, request);
      writeLine(socket, { id: request.id, ok: true, result } satisfies ShellResponse);
    } catch (error) {
      writeLine(socket, {
        id: request.id,
        ok: false,
        error: errorMessage(error),
      } satisfies ShellResponse);
    }
  }
}

export async function startShellServer(options: {
  deviceId: string;
  name: string;
  platform: string;
  sessionId: string;
  client: AgentClient;
}): Promise<ShellHandle> {
  await mkdir(dataDir(), { recursive: true });
  const socketPath = shellSocketPath(options.deviceId);
  if (process.platform !== "win32") {
    await removeIfPresent(socketPath);
  }

  const server: Server = createServer((socket) => {
    void handleSocket(socket, options.client, options.sessionId);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await writeFile(shellPidPath(options.deviceId), `${process.pid}\n`, "utf8");
  const meta: ShellMeta = {
    deviceId: options.deviceId,
    name: options.name,
    platform: options.platform,
    sessionId: options.sessionId,
    socketPath,
  };
  await writeFile(shellMetaPath(options.deviceId), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

  return {
    deviceId: options.deviceId,
    sessionId: options.sessionId,
    socketPath,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") {
        await removeIfPresent(socketPath);
      }
      await removeIfPresent(shellPidPath(options.deviceId));
      await removeIfPresent(shellMetaPath(options.deviceId));
    },
  };
}

export async function callShell(
  deviceId: string,
  request: ShellRequest,
  timeoutMs = 70_000,
): Promise<unknown | undefined> {
  const socketPath = shellSocketPath(deviceId);
  const socket = createConnection(socketPath);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
  } catch {
    socket.destroy();
    return undefined;
  }

  try {
    writeLine(socket, request);
    const line = await readJsonLine(socket, timeoutMs);
    const response = JSON.parse(line) as ShellResponse;
    if (!response.ok) {
      throw new Error(response.error || "mpc shell request failed");
    }
    return response.result;
  } finally {
    socket.end();
  }
}

export async function shellIsRunning(deviceId: string): Promise<boolean> {
  try {
    const result = await callShell(deviceId, { op: "ping" }, 1_000);
    return Boolean(result);
  } catch {
    return false;
  }
}
