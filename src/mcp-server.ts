import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ControlConversationStore } from "./control-session.js";
import { startPeer, type PeerRuntime } from "./peer.js";
import {
  AGENT_VERSION,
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

async function resolveSessionDevice(
  runtime: McpRuntime,
  sessionId: string,
): Promise<DeviceRecord> {
  await runtime.registry.refresh();
  const conversation = runtime.conversations.require(sessionId);
  const device = runtime.registry.get(conversation.deviceId);
  if (!device) {
    throw new Error(
      `Control session "${sessionId}" points to a device that is no longer listed. Call create_control again.`,
    );
  }
  if (!device.online) {
    throw new Error(`Device "${device.name}" is offline.`);
  }
  if (!device.authorized) {
    throw new Error(
      `Device "${device.name}" is reachable but the first connection did not complete.`,
    );
  }
  return device;
}

async function withSessionTool<T>(
  runtime: McpRuntime,
  sessionId: string,
  run: (device: DeviceRecord) => Promise<T>,
): Promise<T | ReturnType<typeof errorResult>> {
  return withToolErrors(async () => run(await resolveSessionDevice(runtime, sessionId)));
}

async function createControl(
  runtime: McpRuntime,
  deviceId: string | undefined,
): Promise<ReturnType<typeof textResult>> {
  await runtime.registry.refresh();
  const device = runtime.registry.resolve(deviceId);
  const created = await runtime.registry.clientFor(device).createControlSession();
  runtime.conversations.remember({
    sessionId: created.sessionId,
    deviceId: device.id,
    createdAt: created.createdAt,
  });
  return textResult({
    sessionId: created.sessionId,
    selected: summarize(device),
    createdAt: created.createdAt,
    message: `Created control session ${created.sessionId} for ${device.name} (${device.platform}/${device.arch}). Pass this sessionId on later screenshot, command, and computer-use calls.`,
  });
}

async function computerInput(
  runtime: McpRuntime,
  sessionId: string,
  request: InputRequest,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  return withSessionTool(runtime, sessionId, async (device) => {
    const result = await runtime.registry.clientFor(device).input(request, 15_000, sessionId);
    return textResult({ sessionId, device: summarize(device), result });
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
        "Discover equal LAN peers. Every peer can control other devices and be controlled by them. Returns OS, architecture, addresses, online/auth status, and capabilities so the agent can choose a target.",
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
        return textResult({
          selectedDeviceId: runtime.registry.getSelectedId() ?? null,
          sessions: runtime.conversations.list(),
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
    "create_control",
    {
      title: "Create control session",
      description:
        "Start the only allowed control session on a LAN device and return a sessionId. A device can be controlled by one session at a time. Pass the same sessionId to later screenshot, command, and computer-use tools.",
      inputSchema: z.object({
        deviceId: z
          .string()
          .optional()
          .describe("Device id from list_devices. Defaults to the selected device, or the only online peer."),
      }),
    },
    async ({ deviceId }) => withToolErrors(() => createControl(runtime, deviceId)),
  );

  server.registerTool(
    "select_device",
    {
      title: "Select test device",
      description:
        "Choose a device and create a control session for it. Returns a sessionId that later screenshot, command, and computer-use calls must include.",
      inputSchema: z.object({
        deviceId: z.string().describe("Device id from list_devices"),
      }),
    },
    async ({ deviceId }) => withToolErrors(() => createControl(runtime, deviceId)),
  );

  server.registerTool(
    "get_selected_device",
    {
      title: "Get selected device",
      description: "Return the currently selected test device, if any.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const selectedId = runtime.registry.getSelectedId();
      const sessions = runtime.conversations.list();
      if (!selectedId) {
        return textResult({ selected: null, sessions });
      }
      return textResult({
        selected: runtime.registry.get(selectedId) ?? null,
        sessions,
      });
    },
  );

  server.registerTool(
    "list_controls",
    {
      title: "List control sessions",
      description: "List control sessions created by this MCP controller.",
      annotations: { readOnlyHint: true },
    },
    async () => textResult({ sessions: runtime.conversations.list() }),
  );

  server.registerTool(
    "end_control",
    {
      title: "End control session",
      description: "End a control session and release its sessionId.",
      inputSchema: z.object({
        sessionId: z.string().describe("sessionId returned by create_control or select_device"),
      }),
    },
    async ({ sessionId }) =>
      withToolErrors(async () => {
        const conversation = runtime.conversations.require(sessionId);
        await runtime.registry.refresh();
        const device = runtime.registry.get(conversation.deviceId);
        if (device?.online && device.authorized) {
          await runtime.registry.clientFor(device).endControlSession(sessionId);
        }
        runtime.conversations.forget(sessionId);
        return textResult({
          ended: true,
          sessionId,
          deviceId: conversation.deviceId,
        });
      }),
  );

  const sessionIdSchema = z
    .string()
    .describe("sessionId returned by create_control or select_device for this conversation");
  const coordinateSpaceSchema = z
    .enum(["pixel", "point"])
    .optional()
    .describe("Coordinate space. Default pixel matches the latest screenshot.");

  server.registerTool(
    "screenshot",
    {
      title: "Capture device screenshot",
      description:
        "Capture the screen of the device bound to sessionId and return the image. Create the session with create_control first.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
      }),
    },
    async ({ sessionId }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const shot = await runtime.registry.clientFor(device).screenshot(20_000, sessionId);
        return imageResult(
          {
            sessionId,
            deviceId: device.id,
            name: device.name,
            platform: device.platform,
            ...shotMeta(shot),
          },
          shot,
        );
      }),
  );

  server.registerTool(
    "run_command",
    {
      title: "Run command on device",
      description:
        "Run a command on the device bound to sessionId and return the invoked command parameters plus stdout, stderr, exit code, and duration.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        command: z.string().describe("Command or shell string to run"),
        args: z
          .array(z.string())
          .optional()
          .describe("Argument list. When provided, the command is executed without a shell unless shell=true"),
        cwd: z.string().optional().describe("Working directory on the target device"),
        timeoutMs: z.number().int().positive().optional().describe("Timeout in milliseconds, default 60000"),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables"),
        shell: z.boolean().optional().describe("Force shell execution"),
      }),
    },
    async ({ sessionId, command, args, cwd, timeoutMs, env, shell }) =>
      withSessionTool(runtime, sessionId, async (device) => {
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
          sessionId,
        );
        return textResult({
          sessionId,
          device: summarize(device),
          request: {
            command,
            args: args ?? [],
            cwd: cwd ?? null,
            timeoutMs: timeoutMs ?? 60_000,
            env: env ?? {},
            shell: shell ?? (args?.length ? false : true),
          },
          result,
        });
      }),
  );

  server.registerTool(
    "start_command",
    {
      title: "Start background command",
      description:
        "Start a long-running command on the device bound to sessionId and return immediately with a jobId. Use get_job, job_logs, wait_job, and stop_job to follow it. Unlike run_command, this does not kill the process after 60 seconds.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        command: z.string().describe("Command or shell string to run"),
        args: z
          .array(z.string())
          .optional()
          .describe("Argument list. When provided, the command is executed without a shell unless shell=true"),
        cwd: z.string().optional().describe("Working directory on the target device"),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional timeout in milliseconds. Omit to let the job run until it exits or is stopped."),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables"),
        shell: z.boolean().optional().describe("Force shell execution"),
      }),
    },
    async ({ sessionId, command, args, cwd, timeoutMs, env, shell }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const job = await runtime.registry.clientFor(device).startJob(
          { command, args, cwd, timeoutMs, env, shell },
          sessionId,
        );
        return textResult({ sessionId, device: summarize(device), job });
      }),
  );

  server.registerTool(
    "get_job",
    {
      title: "Get background job status",
      description:
        "Return status, pid, and exit code for a background job started with start_command.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        jobId: z.string().describe("jobId returned by start_command"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, jobId }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const job = await runtime.registry.clientFor(device).getJob(jobId, sessionId);
        return textResult({ sessionId, device: summarize(device), job });
      }),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List background jobs",
      description: "List background jobs on the device bound to sessionId.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const result = await runtime.registry.clientFor(device).listJobs(sessionId);
        return textResult({ sessionId, device: summarize(device), ...result });
      }),
  );

  server.registerTool(
    "job_logs",
    {
      title: "Read background job logs",
      description:
        "Read stdout, stderr, or combined logs for a background job. Use offset/nextOffset to follow output while the job is running, or tailBytes to fetch the last part of a long build or E2E log.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        jobId: z.string().describe("jobId returned by start_command"),
        stream: z.enum(["stdout", "stderr", "combined"]).optional(),
        offset: z.number().int().nonnegative().optional().describe("Byte offset to start reading from"),
        limit: z.number().int().positive().optional().describe("Maximum bytes to return"),
        tailBytes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("If set, return the last N bytes instead of reading from offset"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, jobId, stream, offset, limit, tailBytes }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const logs = await runtime.registry.clientFor(device).jobLogs(
          jobId,
          { stream, offset, limit, tailBytes },
          sessionId,
        );
        return textResult({ sessionId, device: summarize(device), logs });
      }),
  );

  server.registerTool(
    "wait_job",
    {
      title: "Wait for background job",
      description:
        "Wait until a background job exits or the wait timeout elapses. Returns the latest job status, including exitCode when the process has finished.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        jobId: z.string().describe("jobId returned by start_command"),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("How long to wait in milliseconds, default 30000, max 120000"),
      }),
    },
    async ({ sessionId, jobId, timeoutMs }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const job = await runtime.registry
          .clientFor(device)
          .waitJob(jobId, timeoutMs ?? 30_000, sessionId);
        return textResult({ sessionId, device: summarize(device), job });
      }),
  );

  server.registerTool(
    "stop_job",
    {
      title: "Stop background job",
      description: "Stop a background job and its child processes, then return the latest job status.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        jobId: z.string().describe("jobId returned by start_command"),
      }),
    },
    async ({ sessionId, jobId }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const job = await runtime.registry.clientFor(device).stopJob(jobId, sessionId);
        return textResult({ sessionId, device: summarize(device), job });
      }),
  );

  server.registerTool(
    "read_file",
    {
      title: "Read remote file",
      description:
        "Read a chunk of a file on the device bound to sessionId. Use offset and limit for large logs or JSON artifacts instead of dumping the whole file through command stdout.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        path: z.string().describe("Absolute or relative path on the target device"),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().optional(),
        encoding: z.enum(["utf8", "base64"]).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, path: filePath, offset, limit, encoding }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const file = await runtime.registry.clientFor(device).readFile(
          { path: filePath, offset, limit, encoding },
          sessionId,
        );
        return textResult({ sessionId, device: summarize(device), file });
      }),
  );

  server.registerTool(
    "list_dir",
    {
      title: "List remote directory",
      description:
        "List files in a directory on the device bound to sessionId, including E2E artifact folders.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        path: z.string().describe("Directory path on the target device"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, path: dirPath }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const listing = await runtime.registry.clientFor(device).listDir(dirPath, sessionId);
        return textResult({ sessionId, device: summarize(device), listing });
      }),
  );

  server.registerTool(
    "upload_file",
    {
      title: "Upload file or directory",
      description:
        "Copy a local file or directory from this controller machine to the device bound to sessionId. Directories are uploaded recursively.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        localPath: z.string().describe("File or directory on the controller machine"),
        remotePath: z.string().describe("Destination path on the target device"),
      }),
    },
    async ({ sessionId, localPath, remotePath }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const result = await uploadPath(
          runtime.registry.clientFor(device),
          sessionId,
          localPath,
          remotePath,
        );
        return textResult({ sessionId, device: summarize(device), result });
      }),
  );

  server.registerTool(
    "download_file",
    {
      title: "Download file or directory",
      description:
        "Copy a remote file or directory from the device bound to sessionId onto this controller machine. Directories are downloaded recursively so screenshots, failure images, and logs can be retrieved as files.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        remotePath: z.string().describe("File or directory on the target device"),
        localPath: z
          .string()
          .optional()
          .describe("Destination on the controller machine. Defaults to ./mpc-downloads/<name>"),
      }),
    },
    async ({ sessionId, remotePath, localPath }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const destination =
          localPath?.trim() || path.resolve("mpc-downloads", path.basename(remotePath));
        const result = await downloadPath(
          runtime.registry.clientFor(device),
          sessionId,
          remotePath,
          destination,
        );
        return textResult({ sessionId, device: summarize(device), result });
      }),
  );

  server.registerTool(
    "list_processes",
    {
      title: "List remote processes",
      description:
        "List processes on the device bound to sessionId. Use query to filter by name or command line before stopping leftover test processes.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        query: z.string().optional().describe("Optional case-insensitive filter for name or command"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId, query }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const result = await runtime.registry.clientFor(device).listProcesses(query, sessionId);
        return textResult({ sessionId, device: summarize(device), ...result });
      }),
  );

  server.registerTool(
    "kill_process",
    {
      title: "Kill remote process",
      description:
        "Stop a process on the device bound to sessionId. List processes first and pass the exact pid so existing sessions are left alone. tree defaults to true.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        pid: z.number().int().positive().describe("Process id from list_processes"),
        tree: z.boolean().optional().describe("Also stop child processes. Default true."),
        force: z.boolean().optional().describe("Force kill if the process ignores a graceful stop"),
      }),
    },
    async ({ sessionId, pid, tree, force }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const result = await runtime.registry
          .clientFor(device)
          .killProcess({ pid, tree, force }, sessionId);
        return textResult({ sessionId, device: summarize(device), result });
      }),
  );

  server.registerTool(
    "computer_observe",
    {
      title: "Observe remote desktop",
      description:
        "Capture the remote screen for sessionId and return display size plus cursor position. Coordinates for later computer-use actions default to screenshot pixels.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
      }),
    },
    async ({ sessionId }) =>
      withSessionTool(runtime, sessionId, async (device) => {
        const client = runtime.registry.clientFor(device);
        const [display, shot] = await Promise.all([
          client.display(5_000, sessionId),
          client.screenshot(20_000, sessionId),
        ]);
        return imageResult(
          {
            sessionId,
            device: summarize(device),
            display,
            screenshot: shotMeta(shot),
          },
          shot,
        );
      }),
  );

  server.registerTool(
    "computer_move",
    {
      title: "Move remote mouse",
      description: "Move the mouse on the device bound to sessionId. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        x: z.number().describe("Target X"),
        y: z.number().describe("Target Y"),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, x, y, coordinateSpace }) =>
      computerInput(runtime, sessionId, { action: "move", x, y, coordinateSpace }),
  );

  server.registerTool(
    "computer_click",
    {
      title: "Click remote mouse",
      description:
        "Click on the device bound to sessionId. Omit x/y to click at the current cursor. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        x: z.number().optional().describe("Target X"),
        y: z.number().optional().describe("Target Y"),
        button: z.enum(["left", "right", "middle"]).optional(),
        clickCount: z.number().int().positive().optional().describe("1 for click, 2 for double-click"),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, x, y, button, clickCount, coordinateSpace }) =>
      computerInput(runtime, sessionId, {
        action: "click",
        x,
        y,
        button,
        clickCount,
        coordinateSpace,
      }),
  );

  server.registerTool(
    "computer_drag",
    {
      title: "Drag on remote desktop",
      description: "Drag from one point to another on the device bound to sessionId. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        fromX: z.number(),
        fromY: z.number(),
        toX: z.number(),
        toY: z.number(),
        button: z.enum(["left", "right", "middle"]).optional(),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, fromX, fromY, toX, toY, button, coordinateSpace }) =>
      computerInput(runtime, sessionId, {
        action: "drag",
        fromX,
        fromY,
        toX,
        toY,
        button,
        coordinateSpace,
      }),
  );

  server.registerTool(
    "computer_scroll",
    {
      title: "Scroll remote desktop",
      description: "Scroll on the device bound to sessionId. Positive deltaY scrolls up on macOS line units.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        x: z.number().optional(),
        y: z.number().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().describe("Vertical scroll amount"),
        coordinateSpace: coordinateSpaceSchema,
      }),
    },
    async ({ sessionId, x, y, deltaX, deltaY, coordinateSpace }) =>
      computerInput(runtime, sessionId, {
        action: "scroll",
        x,
        y,
        deltaX,
        deltaY,
        coordinateSpace,
      }),
  );

  server.registerTool(
    "computer_type",
    {
      title: "Type on remote device",
      description: "Type a text string on the device bound to sessionId using keyboard events.",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        text: z.string().describe("Text to type"),
      }),
    },
    async ({ sessionId, text }) => computerInput(runtime, sessionId, { action: "type", text }),
  );

  server.registerTool(
    "computer_key",
    {
      title: "Press remote key",
      description:
        "Press a key or shortcut on the device bound to sessionId, for example key=return or key=c with modifiers=[command].",
      inputSchema: z.object({
        sessionId: sessionIdSchema,
        key: z.string().describe("Key name such as return, tab, escape, left, a"),
        modifiers: z
          .array(z.string())
          .optional()
          .describe("Modifiers: command, shift, option, control"),
      }),
    },
    async ({ sessionId, key, modifiers }) =>
      computerInput(runtime, sessionId, { action: "key", key, modifiers }),
  );

  return server;
}
