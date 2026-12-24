import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { startPeer, type PeerRuntime } from "./peer.js";
import {
  AGENT_VERSION,
  type DeviceRecord,
  type InputRequest,
  type ScreenshotResult,
} from "./protocol.js";

export type McpRuntime = PeerRuntime;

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

async function withDeviceTool<T>(
  runtime: McpRuntime,
  deviceId: string | undefined,
  run: (device: DeviceRecord) => Promise<T>,
): Promise<T | ReturnType<typeof errorResult>> {
  return withToolErrors(async () => {
    await runtime.registry.refresh();
    return run(runtime.registry.resolve(deviceId));
  });
}

async function computerInput(
  runtime: McpRuntime,
  deviceId: string | undefined,
  request: InputRequest,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  return withDeviceTool(runtime, deviceId, async (device) => {
    const result = await runtime.registry.clientFor(device).input(request);
    return textResult({ device: summarize(device), result });
  });
}

export async function startMcpRuntime(): Promise<McpRuntime> {
  return startPeer();
}

export function createMcpServer(runtime: McpRuntime): McpServer {
  const server = new McpServer({
    name: "multi-platform-connect",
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
        "Choose the default device for later screenshot, command, and computer-use calls. Prefer this after list_devices when more than one machine is online.",
      inputSchema: z.object({
        deviceId: z.string().describe("Device id from list_devices"),
      }),
    },
    async ({ deviceId }) =>
      withToolErrors(async () => {
        await runtime.registry.refresh();
        const device = runtime.registry.select(deviceId);
        return textResult({
          selected: summarize(device),
          message: `Selected ${device.name} (${device.platform}/${device.arch})`,
        });
      }),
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
      if (!selectedId) {
        return textResult({ selected: null });
      }
      return textResult({ selected: runtime.registry.get(selectedId) ?? null });
    },
  );

  server.registerTool(
    "screenshot",
    {
      title: "Capture device screenshot",
      description:
        "Capture the screen of a LAN device and return the image. Uses the selected device when deviceId is omitted.",
      inputSchema: z.object({
        deviceId: z.string().optional().describe("Target device id; defaults to the selected device"),
      }),
    },
    async ({ deviceId }) =>
      withDeviceTool(runtime, deviceId, async (device) => {
        const shot = await runtime.registry.clientFor(device).screenshot();
        return imageResult(
          {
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
        "Run a command on a LAN device and return the invoked command parameters plus stdout, stderr, exit code, and duration. Uses the selected device when deviceId is omitted.",
      inputSchema: z.object({
        command: z.string().describe("Command or shell string to run"),
        args: z
          .array(z.string())
          .optional()
          .describe("Argument list. When provided, the command is executed without a shell unless shell=true"),
        cwd: z.string().optional().describe("Working directory on the target device"),
        timeoutMs: z.number().int().positive().optional().describe("Timeout in milliseconds, default 60000"),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables"),
        shell: z.boolean().optional().describe("Force shell execution"),
        deviceId: z.string().optional().describe("Target device id; defaults to the selected device"),
      }),
    },
    async ({ command, args, cwd, timeoutMs, env, shell, deviceId }) =>
      withToolErrors(async () => {
        await runtime.registry.refresh();
        const device = runtime.registry.resolve(deviceId);
        const result = await runtime.registry.clientFor(device).exec({
          command,
          args,
          cwd,
          timeoutMs,
          env,
          shell,
        });
        return textResult({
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

  const deviceIdSchema = z
    .string()
    .optional()
    .describe("Target device id; defaults to the selected device");
  const coordinateSpaceSchema = z
    .enum(["pixel", "point"])
    .optional()
    .describe("Coordinate space. Default pixel matches the latest screenshot.");

  server.registerTool(
    "computer_observe",
    {
      title: "Observe remote desktop",
      description:
        "Capture the remote screen and return display size plus cursor position. Coordinates for later computer-use actions default to screenshot pixels.",
      inputSchema: z.object({
        deviceId: deviceIdSchema,
      }),
    },
    async ({ deviceId }) =>
      withDeviceTool(runtime, deviceId, async (device) => {
        const client = runtime.registry.clientFor(device);
        const [display, shot] = await Promise.all([client.display(), client.screenshot()]);
        return imageResult(
          {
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
      description: "Move the mouse on a LAN device. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        x: z.number().describe("Target X"),
        y: z.number().describe("Target Y"),
        coordinateSpace: coordinateSpaceSchema,
        deviceId: deviceIdSchema,
      }),
    },
    async ({ x, y, coordinateSpace, deviceId }) =>
      computerInput(runtime, deviceId, { action: "move", x, y, coordinateSpace }),
  );

  server.registerTool(
    "computer_click",
    {
      title: "Click remote mouse",
      description:
        "Click on a LAN device. Omit x/y to click at the current cursor. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        x: z.number().optional().describe("Target X"),
        y: z.number().optional().describe("Target Y"),
        button: z.enum(["left", "right", "middle"]).optional(),
        clickCount: z.number().int().positive().optional().describe("1 for click, 2 for double-click"),
        coordinateSpace: coordinateSpaceSchema,
        deviceId: deviceIdSchema,
      }),
    },
    async ({ x, y, button, clickCount, coordinateSpace, deviceId }) =>
      computerInput(runtime, deviceId, {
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
      description: "Drag from one point to another on a LAN device. Default coordinates are screenshot pixels.",
      inputSchema: z.object({
        fromX: z.number(),
        fromY: z.number(),
        toX: z.number(),
        toY: z.number(),
        button: z.enum(["left", "right", "middle"]).optional(),
        coordinateSpace: coordinateSpaceSchema,
        deviceId: deviceIdSchema,
      }),
    },
    async ({ fromX, fromY, toX, toY, button, coordinateSpace, deviceId }) =>
      computerInput(runtime, deviceId, {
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
      description: "Scroll on a LAN device. Positive deltaY scrolls up on macOS line units.",
      inputSchema: z.object({
        x: z.number().optional(),
        y: z.number().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().describe("Vertical scroll amount"),
        coordinateSpace: coordinateSpaceSchema,
        deviceId: deviceIdSchema,
      }),
    },
    async ({ x, y, deltaX, deltaY, coordinateSpace, deviceId }) =>
      computerInput(runtime, deviceId, {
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
      description: "Type a text string on a LAN device using keyboard events.",
      inputSchema: z.object({
        text: z.string().describe("Text to type"),
        deviceId: deviceIdSchema,
      }),
    },
    async ({ text, deviceId }) => computerInput(runtime, deviceId, { action: "type", text }),
  );

  server.registerTool(
    "computer_key",
    {
      title: "Press remote key",
      description:
        "Press a key or shortcut on a LAN device, for example key=return or key=c with modifiers=[command].",
      inputSchema: z.object({
        key: z.string().describe("Key name such as return, tab, escape, left, a"),
        modifiers: z
          .array(z.string())
          .optional()
          .describe("Modifiers: command, shift, option, control"),
        deviceId: deviceIdSchema,
      }),
    },
    async ({ key, modifiers, deviceId }) =>
      computerInput(runtime, deviceId, { action: "key", key, modifiers }),
  );

  return server;
}
