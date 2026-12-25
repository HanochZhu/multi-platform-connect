import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AgentClient } from "./client.js";
import { ControlConversationStore } from "./control-session.js";
import { startPeer, type PeerRuntime } from "./peer.js";
import {
  AGENT_VERSION,
  MAX_MCP_JOB_WAIT_MS,
  type DeviceRecord,
  type InputRequest,
  type ScreenshotResult,
} from "./protocol.js";
import { downloadPath, uploadPath } from "./transfer.js";

export interface McpRuntime extends PeerRuntime {
  conversations: ControlConversationStore;
}

function textResult(data: unknown): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError: false;
} {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
    isError: false,
  };
}

function errorResult(error: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

type DeviceSummary = Pick<
  DeviceRecord,
  | "id"
  | "name"
  | "hostname"
  | "platform"
  | "arch"
  | "host"
  | "port"
  | "online"
  | "authorized"
  | "capabilities"
  | "lanAddresses"
  | "source"
  | "lastSeenAt"
  | "error"
>;

function summarize(device: DeviceRecord): DeviceSummary {
  return {
    id: device.id,
    name: device.name,
    hostname: device.hostname,
    platform: device.platform,
    arch: device.arch,
    host: device.host,
    port: device.port,
    online: device.online,
    authorized: device.authorized,
    capabilities: device.capabilities,
    lanAddresses: device.lanAddresses,
    source: device.source,
    lastSeenAt: device.lastSeenAt,
    error: device.error,
  };
}

async function withToolErrors<T>(run: () => Promise<T>): Promise<T | ReturnType<typeof errorResult>> {
  try {
    return await run();
  } catch (error) {
    return errorResult(error);
  }
}

function shotMeta(shot: ScreenshotResult): {
  mimeType: ScreenshotResult["mimeType"];
  width?: number;
  height?: number;
  bytes: number;
} {
  return {
    mimeType: shot.mimeType,
    width: shot.width,
    height: shot.height,
    bytes: shot.bytes,
  };
}

function imageResult(
  meta: unknown,
  shot: ScreenshotResult,
): {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: ScreenshotResult["mimeType"] }
  >;
} {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(meta, null, 2) },
      { type: "image" as const, data: shot.data, mimeType: shot.mimeType },
    ],
  };
}

interface SessionBinding {
  sessionId?: string;
  deviceId?: string;
}

function isReadyDevice(device: DeviceRecord | undefined): device is DeviceRecord {
  return Boolean(device?.online && device.authorized);
}

function assertDeviceReady(device: DeviceRecord, sessionId?: string): DeviceRecord {
  if (!device.online) {
    throw new Error(`Device "${device.name}" is offline.`);
  }
  if (!device.authorized) {
    throw new Error(
      `Device "${device.name}" is reachable but the first connection did not complete.`,
    );
  }
  if (sessionId && !device.id) {
    throw new Error(
      `Control session "${sessionId}" points to a device that is no longer listed. Call select_device again.`,
    );
  }
  return device;
}

async function lookupDevice(runtime: McpRuntime, deviceId?: string): Promise<DeviceRecord> {
  if (deviceId) {
    if (isReadyDevice(runtime.registry.get(deviceId))) {
      return runtime.registry.select(deviceId);
    }
  } else {
    const selectedId = runtime.registry.getSelectedId();
    const selected = selectedId ? runtime.registry.get(selectedId) : undefined;
    if (isReadyDevice(selected)) {
      return selected;
    }
    const available = runtime.registry.list().filter(isReadyDevice);
    if (available.length === 1) {
      return runtime.registry.select(available[0].id);
    }
  }
  await runtime.registry.refresh();
  return assertDeviceReady(runtime.registry.resolve(deviceId));
}

function isUnknownSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("Unknown or expired control session") ||
    message.includes("Unknown control session")
  );
}

async function rememberControlSession(
  runtime: McpRuntime,
  device: DeviceRecord,
): Promise<string> {
  const created = await runtime.registry.clientFor(device).createControlSession();
  runtime.conversations.forgetDevice(device.id);
  runtime.conversations.remember({
    sessionId: created.sessionId,
    deviceId: device.id,
    createdAt: created.createdAt,
  });
  runtime.registry.select(device.id);
  return created.sessionId;
}

async function ensureBoundSession(
  runtime: McpRuntime,
  binding: SessionBinding,
): Promise<{ sessionId: string; device: DeviceRecord }> {
  if (binding.sessionId) {
    const conversation = runtime.conversations.require(binding.sessionId);
    const cached = runtime.registry.get(conversation.deviceId);
    if (cached) {
      return {
        sessionId: conversation.sessionId,
        device: assertDeviceReady(cached, conversation.sessionId),
      };
    }
    return {
      sessionId: conversation.sessionId,
      device: await lookupDevice(runtime, conversation.deviceId),
    };
  }

  const device = await lookupDevice(runtime, binding.deviceId);
  const existing = runtime.conversations.findByDeviceId(device.id);
  const sessionId = existing?.sessionId ?? (await rememberControlSession(runtime, device));
  return { sessionId, device };
}

async function withBoundSessionTool<T>(
  runtime: McpRuntime,
  binding: SessionBinding,
  run: (device: DeviceRecord, sessionId: string) => Promise<T>,
): Promise<T | ReturnType<typeof errorResult>> {
  return withToolErrors(async () => {
    const bound = await ensureBoundSession(runtime, binding);
    try {
      return await run(bound.device, bound.sessionId);
    } catch (error) {
      if (binding.sessionId || !isUnknownSessionError(error)) {
        throw error;
      }
      runtime.conversations.forget(bound.sessionId);
      const sessionId = await rememberControlSession(runtime, bound.device);
      return run(bound.device, sessionId);
    }
  });
}

function sessionResult<T extends object>(
  sessionId: string,
  device: DeviceRecord,
  payload: T,
): ReturnType<typeof textResult> {
  return textResult({
    sessionId,
    device: summarize(device),
    ...payload,
  });
}

const commandFields = {
  command: z.string().describe("Command or shell string to run"),
  args: z
    .array(z.string())
    .optional()
    .describe("Argument list. When provided, the command is executed without a shell unless shell=true"),
  cwd: z.string().optional().describe("Working directory on the target device"),
  env: z.record(z.string(), z.string()).optional().describe("Extra environment variables"),
  shell: z.boolean().optional().describe("Force shell execution"),
};

const jobIdSchema = z.string().describe("jobId returned by job with action=start");

function requireValue<T>(value: T | undefined, message: string): T {
  if (value === undefined || value === "") {
    throw new Error(message);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function listDeviceOccupancy(runtime: McpRuntime): Promise<unknown[]> {
  const devices = runtime.registry.list().filter((device) => device.online && device.authorized);
  return Promise.all(
    devices.map(async (device) => {
      try {
        const listed = await runtime.registry.clientFor(device).listControlSessions();
        return {
          deviceId: device.id,
          inputSessionId: listed.inputSessionId,
          sessions: listed.sessions,
          jobs: listed.jobs,
        };
      } catch (error) {
        return {
          deviceId: device.id,
          error: errorMessage(error),
        };
      }
    }),
  );
}

async function writeBoundStdin(
  client: AgentClient,
  sessionId: string,
  jobId: string | undefined,
  data: string | undefined,
  encoding: "utf8" | "base64" | undefined,
  end: boolean | undefined,
): Promise<unknown> {
  return client.jobStdin(
    requireValue(jobId, "jobId is required when action=stdin"),
    {
      data: requireValue(data, "data is required when action=stdin"),
      encoding,
      end,
    },
    sessionId,
  );
}

async function selectDevice(
  runtime: McpRuntime,
  deviceId: string | undefined,
): Promise<ReturnType<typeof textResult>> {
  const bound = await ensureBoundSession(runtime, { deviceId });
  const conversation = runtime.conversations.require(bound.sessionId);
  return textResult({
    sessionId: bound.sessionId,
    selected: summarize(bound.device),
    createdAt: conversation.createdAt,
    message: `Control session ${bound.sessionId} is ready for ${bound.device.name} (${bound.device.platform}/${bound.device.arch}). Later tools can pass this sessionId, or just deviceId.`,
  });
}

async function computerInput(
  runtime: McpRuntime,
  binding: SessionBinding,
  request: InputRequest,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  return withBoundSessionTool(runtime, binding, async (device, sessionId) => {
    const result = await runtime.registry.clientFor(device).input(request, 15_000, sessionId);
    return sessionResult(sessionId, device, { result });
  });
}

export async function startMcpRuntime(): Promise<McpRuntime> {
  const runtime = await startPeer();
  return {
    ...runtime,
    conversations: new ControlConversationStore(),
  };
}

export function createMcpServer(runtime: McpRuntime): McpServer {
  const server = new McpServer({
    name: "mpc",
    version: AGENT_VERSION,
  });

  server.registerTool(
    "list_devices",
    {
      title: "List LAN devices",
      description:
        "Discover equal LAN peers. Every peer can control other devices and be controlled by them. Returns OS, architecture, addresses, online/auth status, capabilities, the selected device, and current control sessions.",
      inputSchema: z.object({
        platform: z
          .enum(["darwin", "linux", "win32", "android"])
          .optional()
          .describe("Optional OS filter"),
        onlineOnly: z.boolean().optional().describe("If true, hide offline devices"),
        refresh: z.boolean().optional().describe("If true, rescan the LAN before listing"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ platform, onlineOnly, refresh }) =>
      withToolErrors(async () => {
        if (refresh !== false) {
          await delay(800);
          await runtime.registry.refresh();
        }
        let devices = runtime.registry.list().map(summarize);
        if (platform) {
          devices = devices.filter((device) => device.platform === platform);
        }
        if (onlineOnly) {
          devices = devices.filter((device) => device.online);
        }
        const occupancy = await listDeviceOccupancy(runtime);
        return textResult({
          selectedDeviceId: runtime.registry.getSelectedId() ?? null,
          sessions: runtime.conversations.list(),
          occupancy,
          count: devices.length,
          devices,
        });
      }),
  );

  server.registerTool(
    "get_device",
    {
      title: "Get device details",
      description:
        "Return detailed information for one LAN device, including CPU, memory, user, LAN addresses, and capabilities.",
      inputSchema: z.object({
        deviceId: z.string().describe("Device id from list_devices"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ deviceId }) =>
      withToolErrors(async () => {
        await runtime.registry.refresh();
        const device = runtime.registry.get(deviceId);
        if (!device) {
          throw new Error(`Unknown device "${deviceId}"`);
        }
        return textResult(device);
      }),
  );

  server.registerTool(
    "select_device",
    {
      title: "Select test device",
      description:
        "Choose the default device and create or reuse a control session for it. Later tools can pass this deviceId, or omit it to use the selected device.",
      inputSchema: z.object({
        deviceId: z.string().describe("Device id from list_devices"),
      }),
    },
    async ({ deviceId }) => withToolErrors(() => selectDevice(runtime, deviceId)),
  );

  const sessionIdSchema = z
    .string()
    .optional()
    .describe(
      "Optional sessionId from select_device. When omitted, the MCP process reuses or creates a session for deviceId.",
    );
  const deviceIdSchema = z
    .string()
    .optional()
    .describe("Target device id from list_devices. Used when sessionId is omitted.");
  const sessionBindingSchema = {
    sessionId: sessionIdSchema,
    deviceId: deviceIdSchema,
  };
  const coordinateSpaceSchema = z
    .enum(["pixel", "point"])
    .optional()
    .describe("Coordinate space. Default pixel matches the latest screenshot.");

  server.registerTool(
    "run_command",
    {
      title: "Run command on device",
      description:
        "Run a command on a LAN device and return the invoked command parameters plus stdout, stderr, exit code, and duration. Uses the session cwd and env unless cwd/env are passed. cd and simple export commands update that persistent shell. Pass deviceId; sessionId is optional because this MCP process keeps one control session per device.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        ...commandFields,
        timeoutMs: z.number().int().positive().optional().describe("Timeout in milliseconds, default 60000"),
      }),
    },
    async ({ sessionId, deviceId, command, args, cwd, timeoutMs, env, shell }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const result = await runtime.registry.clientFor(device).exec(
          {
            command,
            args,
            cwd,
            timeoutMs,
            env,
            shell,
          },
          undefined,
          boundSessionId,
        );
        return sessionResult(boundSessionId, device, {
          request: {
            command,
            args: args ?? [],
            cwd: cwd ?? null,
            timeoutMs: timeoutMs ?? 60_000,
            env: env ?? {},
            shell: shell ?? !args?.length,
          },
          result,
        });
      }),
  );

  server.registerTool(
    "job",
    {
      title: "Manage background jobs",
      description:
        "Start, inspect, follow, wait for, write stdin to, or stop a background command. action=start returns a jobId immediately. action=wait returns current status and the latest logs even if the job is still running, so one call is enough to decide the next step. action=events drains completion notices. action=status includes pid, alive, CPU, and recent output. Pass deviceId; sessionId is optional.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        action: z
          .enum(["start", "status", "list", "logs", "wait", "stop", "stdin", "events"])
          .describe("start, status, list, logs, wait, stop, stdin, or events"),
        command: z.string().optional().describe("Required when action=start. Command or shell string to run"),
        args: commandFields.args,
        cwd: commandFields.cwd,
        env: commandFields.env,
        shell: commandFields.shell,
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("For start: optional job timeout. For wait: how long to wait, default 20000, max 25000. A timed-out wait still returns status and latest logs."),
        jobId: jobIdSchema.optional().describe("Required for status, logs, wait, stop, and stdin"),
        data: z.string().optional().describe("Required when action=stdin. Text or base64 to write to the job."),
        encoding: z.enum(["utf8", "base64"]).optional(),
        end: z.boolean().optional().describe("If true, close stdin after writing."),
        pty: z.boolean().optional().describe("Start the job on a PTY when the OS supports it. Default true."),
        stream: z.enum(["stdout", "stderr", "combined"]).optional(),
        offset: z.number().int().nonnegative().optional().describe("Byte offset to start reading logs from"),
        limit: z.number().int().positive().optional().describe("Maximum log bytes to return"),
        tailBytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("If set, return the last N bytes of logs instead of reading from offset"),
        tail: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Alias of tailBytes. Use 2000 to inspect the latest build or test output."),
      }),
    },
    async ({
      sessionId,
      deviceId,
      action,
      command,
      args,
      cwd,
      timeoutMs,
      env,
      shell,
      jobId,
      stream,
      offset,
      limit,
      tailBytes,
      tail,
      data,
      encoding,
      end,
      pty,
    }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const client = runtime.registry.clientFor(device);
        switch (action) {
          case "start": {
            const job = await client.startJob(
              {
                command: requireValue(command, "command is required when action=start"),
                args,
                cwd,
                timeoutMs,
                env,
                shell,
                pty,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, {
              job,
              next: "Call job wait or job status. wait returns latest logs even if the job is still running.",
            });
          }
          case "list": {
            const result = await client.listJobs(boundSessionId);
            const events = await client.jobEvents(boundSessionId);
            return sessionResult(boundSessionId, device, { ...result, completed: events.events });
          }
          case "status": {
            const job = await client.getJob(
              requireValue(jobId, "jobId is required when action=status"),
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { job });
          }
          case "logs": {
            const logs = await client.jobLogs(
              requireValue(jobId, "jobId is required when action=logs"),
              { stream, offset, limit, tailBytes: tailBytes ?? tail },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { logs });
          }
          case "wait": {
            const waited = await client.waitJob(
              requireValue(jobId, "jobId is required when action=wait"),
              Math.min(timeoutMs ?? 20_000, MAX_MCP_JOB_WAIT_MS),
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, waited);
          }
          case "stop": {
            const job = await client.stopJob(
              requireValue(jobId, "jobId is required when action=stop"),
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { job });
          }
          case "stdin": {
            const result = await writeBoundStdin(
              client,
              boundSessionId,
              jobId,
              data,
              encoding,
              end,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "events": {
            const events = await client.jobEvents(boundSessionId);
            return sessionResult(boundSessionId, device, events);
          }
        }
      }),
  );

  server.registerTool(
    "shell",
    {
      title: "Persistent remote shell",
      description:
        "Reuse one remote shell context per control session. action=status returns cwd and env. action=cd changes directory. action=env sets or unsets variables. action=exec runs a command in that context. action=stdin writes to a running job.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        action: z.enum(["status", "cd", "env", "exec", "stdin"]).describe("status, cd, env, exec, or stdin"),
        path: z.string().optional().describe("Directory for action=cd"),
        env: commandFields.env,
        unset: z.array(z.string()).optional().describe("Environment variable names to remove"),
        command: commandFields.command.optional(),
        args: commandFields.args,
        cwd: commandFields.cwd,
        timeoutMs: z.number().int().positive().optional(),
        shell: commandFields.shell,
        jobId: jobIdSchema.optional(),
        data: z.string().optional(),
        encoding: z.enum(["utf8", "base64"]).optional(),
        end: z.boolean().optional(),
      }),
    },
    async ({
      sessionId,
      deviceId,
      action,
      path: shellPath,
      env,
      unset,
      command,
      args,
      cwd,
      timeoutMs,
      shell,
      jobId,
      data,
      encoding,
      end,
    }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const client = runtime.registry.clientFor(device);
        switch (action) {
          case "status": {
            const context = await client.shellStatus(boundSessionId);
            return sessionResult(boundSessionId, device, { shell: context });
          }
          case "cd": {
            const context = await client.shellCd(
              requireValue(shellPath, "path is required when action=cd"),
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { shell: context });
          }
          case "env": {
            const context = await client.shellEnv(env, unset, boundSessionId);
            return sessionResult(boundSessionId, device, { shell: context });
          }
          case "exec": {
            const result = await client.exec(
              {
                command: requireValue(command, "command is required when action=exec"),
                args,
                cwd,
                timeoutMs,
                env,
                shell,
              },
              undefined,
              boundSessionId,
            );
            const context = await client.shellStatus(boundSessionId);
            return sessionResult(boundSessionId, device, { result, shell: context });
          }
          case "stdin": {
            const result = await writeBoundStdin(
              client,
              boundSessionId,
              jobId,
              data,
              encoding,
              end,
            );
            return sessionResult(boundSessionId, device, { result });
          }
        }
      }),
  );

  server.registerTool(
    "file",
    {
      title: "Read or transfer remote files",
      description:
        "Read, write, list, glob, grep, upload, or download remote files. Relative paths resolve against the session cwd. action=read/list/write need path. action=glob/grep need pattern. action=upload needs localPath and remotePath. action=download needs remotePath.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        action: z
          .enum(["read", "list", "write", "glob", "grep", "upload", "download"])
          .describe("read, list, write, glob, grep, upload, or download"),
        path: z.string().optional().describe("Remote file or directory path. Required for read, list, and write. Optional search root for glob and grep."),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().optional(),
        encoding: z.enum(["utf8", "base64"]).optional(),
        content: z.string().optional().describe("Required when action=write"),
        pattern: z.string().optional().describe("Glob or grep pattern"),
        glob: z.string().optional().describe("Optional filename glob for grep, for example *.log"),
        regex: z.boolean().optional().describe("Treat grep pattern as a regular expression"),
        ignoreCase: z.boolean().optional(),
        localPath: z
          .string()
          .optional()
          .describe("Path on the controller machine. Required for upload. Optional for download."),
        remotePath: z.string().optional().describe("Path on the target device. Required for upload and download."),
      }),
    },
    async ({
      sessionId,
      deviceId,
      action,
      path: filePath,
      offset,
      limit,
      encoding,
      content,
      pattern,
      glob,
      regex,
      ignoreCase,
      localPath,
      remotePath,
    }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const client = runtime.registry.clientFor(device);
        switch (action) {
          case "read": {
            const file = await client.readFile(
              {
                path: requireValue(filePath, "path is required when action=read"),
                offset,
                limit,
                encoding,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { file });
          }
          case "list": {
            const listing = await client.listDir(
              requireValue(filePath, "path is required when action=list"),
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { listing });
          }
          case "write": {
            const file = await client.writeFile(
              {
                path: requireValue(filePath, "path is required when action=write"),
                content: requireValue(content, "content is required when action=write"),
                encoding,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { file });
          }
          case "glob": {
            const result = await client.globFiles(
              {
                path: filePath,
                pattern: requireValue(pattern, "pattern is required when action=glob"),
                limit,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "grep": {
            const result = await client.grepFiles(
              {
                path: filePath,
                pattern: requireValue(pattern, "pattern is required when action=grep"),
                glob,
                regex,
                ignoreCase,
                limit,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "upload": {
            const result = await uploadPath(
              client,
              boundSessionId,
              requireValue(localPath, "localPath is required when action=upload"),
              requireValue(remotePath, "remotePath is required when action=upload"),
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "download": {
            const remote = requireValue(remotePath, "remotePath is required when action=download");
            const destination =
              localPath?.trim() || path.resolve("mpc-downloads", path.basename(remote));
            const result = await downloadPath(client, boundSessionId, remote, destination);
            return sessionResult(boundSessionId, device, { result });
          }
        }
      }),
  );

  server.registerTool(
    "process",
    {
      title: "List or stop remote processes",
      description:
        "List processes on the target device, or stop one by pid. Use action=list with query before action=kill so existing sessions are left alone. tree defaults to true.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        action: z.enum(["list", "kill"]).describe("list or kill"),
        query: z.string().optional().describe("Optional case-insensitive filter for name or command"),
        pid: z.number().int().positive().optional().describe("Required when action=kill. Process id from action=list."),
        tree: z.boolean().optional().describe("Also stop child processes. Default true."),
        force: z.boolean().optional().describe("Force kill if the process ignores a graceful stop"),
      }),
    },
    async ({ sessionId, deviceId, action, query, pid, tree, force }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const client = runtime.registry.clientFor(device);
        switch (action) {
          case "list": {
            const result = await client.listProcesses(query, boundSessionId);
            return sessionResult(boundSessionId, device, result);
          }
          case "kill": {
            const result = await client.killProcess(
              { pid: requireValue(pid, "pid is required when action=kill"), tree, force },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
        }
      }),
  );

  server.registerTool(
    "workspace",
    {
      title: "Prepare a remote git workspace",
      description:
        "Find an existing remote checkout, inspect it, create or reuse an isolated worktree, and match build artifacts to a target SHA. action=discover lists checkouts by repo URL, project name, or path. action=inspect reports git status, HEAD, remotes, submodules, worktrees, caches, and artifacts. action=ensure fetches a SHA or branch and adds a detached worktree without switching or overwriting a dirty main checkout. action=artifacts finds cowork.exe, release directories, and installers, and marks whether each one belongs to the requested SHA. action=occupancy reports compile/test jobs and running Cowork processes. action=prepare runs discover, ensure, inspect, artifacts, and occupancy in one call and returns compilePath. Compile and collect evidence with job, shell, and file after prepare.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        action: z
          .enum(["discover", "inspect", "ensure", "artifacts", "occupancy", "prepare"])
          .describe("discover, inspect, ensure, artifacts, occupancy, or prepare"),
        query: z
          .string()
          .optional()
          .describe("Repo URL, project name, or path. Required for prepare. Optional filter for discover."),
        path: z.string().optional().describe("Checkout or worktree path. Required for inspect, ensure, and artifacts."),
        ref: z.string().optional().describe("SHA or branch to fetch. Required for ensure and prepare."),
        sha: z.string().optional().describe("Target SHA for artifacts. Required when action=artifacts."),
        roots: z.array(z.string()).optional().describe("Extra search roots for discover or prepare."),
        worktreePath: z.string().optional().describe("Optional destination for a new worktree."),
        fetch: z.boolean().optional().describe("Fetch remotes before ensure. Default true."),
        maxDepth: z.number().int().positive().optional().describe("Discover walk depth, default 4."),
        limit: z.number().int().positive().optional().describe("Maximum discover results, default 40."),
      }),
    },
    async ({
      sessionId,
      deviceId,
      action,
      query,
      path: workspacePath,
      ref,
      sha,
      roots,
      worktreePath,
      fetch,
      maxDepth,
      limit,
    }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const client = runtime.registry.clientFor(device);
        switch (action) {
          case "discover": {
            const result = await client.discoverWorkspace(
              { query, roots, maxDepth, limit },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "inspect": {
            const result = await client.inspectWorkspace(
              { path: requireValue(workspacePath, "path is required when action=inspect") },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "ensure": {
            const result = await client.ensureWorkspace(
              {
                path: requireValue(workspacePath, "path is required when action=ensure"),
                ref: requireValue(ref, "ref is required when action=ensure"),
                worktreePath,
                fetch,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "artifacts": {
            const result = await client.artifactsWorkspace(
              {
                path: requireValue(workspacePath, "path is required when action=artifacts"),
                sha: requireValue(sha, "sha is required when action=artifacts"),
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, { result });
          }
          case "occupancy": {
            const result = await client.occupancyWorkspace({ path: workspacePath }, boundSessionId);
            return sessionResult(boundSessionId, device, { result });
          }
          case "prepare": {
            const result = await client.prepareWorkspace(
              {
                query: requireValue(query, "query is required when action=prepare"),
                ref: requireValue(ref, "ref is required when action=prepare"),
                roots,
                worktreePath,
                fetch,
              },
              boundSessionId,
            );
            return sessionResult(boundSessionId, device, {
              result,
              next: "Compile in result.compilePath with job start, then wait. Use artifacts.matching only when matchesHead is true.",
            });
          }
        }
      }),
  );

  server.registerTool(
    "computer_observe",
    {
      title: "Observe remote desktop",
      description:
        "Capture the remote screen and return the image, display size, cursor position, window list, and clickable accessibility refs. Coordinates for later computer-use actions default to screenshot pixels. Pass a returned ref to computer_click or computer_type.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        app: z.string().optional().describe("Optional application name to inspect"),
        windowId: z.string().optional().describe("Optional window id from a previous observe"),
        includeTree: z.boolean().optional().describe("If true, include the accessibility tree"),
      }),
    },
    async ({ sessionId, deviceId, app, windowId, includeTree }) =>
      withBoundSessionTool(runtime, { sessionId, deviceId }, async (device, boundSessionId) => {
        const client = runtime.registry.clientFor(device);
        const [display, shot, desktop] = await Promise.all([
          client.display(5_000, boundSessionId),
          client.screenshot(20_000, boundSessionId),
          client.inspectDesktop({ app, windowId, includeTree }, boundSessionId).catch((error) => ({
            windows: [],
            error: errorMessage(error),
          })),
        ]);
        return imageResult(
          {
            sessionId: boundSessionId,
            device: summarize(device),
            display,
            screenshot: shotMeta(shot),
            desktop,
          },
          shot,
        );
      }),
  );

  server.registerTool(
    "computer_move",
    {
      title: "Move remote mouse",
      description: "Move the mouse on the target device. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        x: z.number().describe("Target X"),
        y: z.number().describe("Target Y"),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, deviceId, x, y, coordinateSpace }) =>
      computerInput(runtime, { sessionId, deviceId }, { action: "move", x, y, coordinateSpace }),
  );

  server.registerTool(
    "computer_click",
    {
      title: "Click remote mouse",
      description:
        "Click on the target device. Pass ref from computer_observe to click a control, or omit x/y to click at the current cursor. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        x: z.number().optional().describe("Target X"),
        y: z.number().optional().describe("Target Y"),
        ref: z.string().optional().describe("Accessibility ref from computer_observe, for example @snapshot:e8"),
        button: z.enum(["left", "right", "middle"]).optional(),
        clickCount: z.number().int().positive().optional().describe("1 for click, 2 for double-click"),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, deviceId, x, y, ref, button, clickCount, coordinateSpace }) =>
      computerInput(
        runtime,
        { sessionId, deviceId },
        { action: "click", x, y, ref, button, clickCount, coordinateSpace },
      ),
  );

  server.registerTool(
    "computer_drag",
    {
      title: "Drag on remote desktop",
      description: "Drag from one point to another on the target device. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        fromX: z.number(),
        fromY: z.number(),
        toX: z.number(),
        toY: z.number(),
        button: z.enum(["left", "right", "middle"]).optional(),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, deviceId, fromX, fromY, toX, toY, button, coordinateSpace }) =>
      computerInput(
        runtime,
        { sessionId, deviceId },
        { action: "drag", fromX, fromY, toX, toY, button, coordinateSpace },
      ),
  );

  server.registerTool(
    "computer_scroll",
    {
      title: "Scroll remote desktop",
      description: "Scroll on the target device. Positive deltaY scrolls up on macOS line units.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        x: z.number().optional(),
        y: z.number().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().describe("Vertical scroll amount"),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, deviceId, x, y, deltaX, deltaY, coordinateSpace }) =>
      computerInput(
        runtime,
        { sessionId, deviceId },
        { action: "scroll", x, y, deltaX, deltaY, coordinateSpace },
      ),
  );

  server.registerTool(
    "computer_type",
    {
      title: "Type on remote device",
      description: "Type a text string on the target device using keyboard events.",
      inputSchema: z.object({
        ...sessionBindingSchema,
        text: z.string().describe("Text to type"),
        ref: z.string().optional().describe("Optional accessibility ref from computer_observe"),
      }),
    },
    async ({ sessionId, deviceId, text, ref }) =>
      computerInput(runtime, { sessionId, deviceId }, { action: "type", text, ref }),
  );

  server.registerTool(
    "computer_key",
    {
      title: "Press remote key",
      description:
        "Press a key or shortcut on the target device, for example key=return or key=c with modifiers=[command].",
      inputSchema: z.object({
        ...sessionBindingSchema,
        key: z.string().describe("Key name such as return, tab, escape, left, a"),
        modifiers: z
          .array(z.string())
          .optional()
          .describe("Modifiers: command, shift, option, control"),
      }),
    },
    async ({ sessionId, deviceId, key, modifiers }) =>
      computerInput(runtime, { sessionId, deviceId }, { action: "key", key, modifiers }),
  );

  return server;
}
