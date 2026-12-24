import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { startAgent, type RunningAgent } from "./agent-server.js";
import { loadConfig, type AppConfig } from "./config.js";
import { DeviceDiscovery } from "./discovery.js";
import { AGENT_VERSION, type DeviceRecord } from "./protocol.js";
import { DeviceRegistry } from "./registry.js";

export interface McpRuntime {
  registry: DeviceRegistry;
  discovery: DeviceDiscovery;
  localAgent?: RunningAgent;
  close: () => Promise<void>;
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

async function startLocalAgent(config: AppConfig): Promise<RunningAgent | undefined> {
  if (process.env.MPC_NO_LOCAL_AGENT === "1") {
    return undefined;
  }
  try {
    return await startAgent({
      port: config.agentPort,
      token: config.token,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EADDRINUSE") {
      throw error;
    }
    console.error(
      `local agent port ${config.agentPort} is already in use; reusing the existing agent`,
    );
    return undefined;
  }
}

export async function startMcpRuntime(): Promise<McpRuntime> {
  const config = await loadConfig();
  const localAgent = await startLocalAgent(config);

  const discovery = new DeviceDiscovery({
    peers: config.peers,
    localPort: localAgent?.port ?? config.agentPort,
  });
  discovery.start();
  const registry = new DeviceRegistry(discovery, config.token);
  await delay(1_200);
  await registry.refresh();

  return {
    registry,
    discovery,
    localAgent,
    close: async () => {
      discovery.stop();
      await localAgent?.close();
    },
  };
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
        "Discover devices on the local network that are running the multi-platform-connect agent. Returns OS, architecture, addresses, online/auth status, and capabilities so the agent can choose a test target.",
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
        "Choose the default device for later screenshot and command calls. Prefer this after list_devices when more than one machine is online.",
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
      withToolErrors(async () => {
        await runtime.registry.refresh();
        const device = runtime.registry.resolve(deviceId);
        const shot = await runtime.registry.clientFor(device).screenshot();
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  deviceId: device.id,
                  name: device.name,
                  platform: device.platform,
                  mimeType: shot.mimeType,
                  bytes: shot.bytes,
                },
                null,
                2,
              ),
            },
            {
              type: "image" as const,
              data: shot.data,
              mimeType: shot.mimeType,
            },
          ],
        };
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

  return server;
}
