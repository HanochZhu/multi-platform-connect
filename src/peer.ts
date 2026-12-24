import { setTimeout as delay } from "node:timers/promises";
import { startAgent, type RunningAgent } from "./agent-server.js";
import { loadConfig, type AppConfig } from "./config.js";
import { DeviceDiscovery } from "./discovery.js";
import { DeviceRegistry } from "./registry.js";

export interface StartPeerOptions {
  host?: string;
  port?: number;
  deviceName?: string;
  token?: string;
  deviceId?: string;
  peers?: string[];
  advertise?: boolean;
  startLocalAgent?: boolean;
  waitMs?: number;
}

export interface PeerRuntime {
  config: AppConfig;
  registry: DeviceRegistry;
  discovery: DeviceDiscovery;
  localAgent?: RunningAgent;
  localPort: number;
  close: () => Promise<void>;
}

function isAddressInUse(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EADDRINUSE";
}

async function launchLocalAgent(
  config: AppConfig,
  options: StartPeerOptions,
): Promise<RunningAgent | undefined> {
  if (options.startLocalAgent === false || process.env.MPC_NO_LOCAL_AGENT === "1") {
    return undefined;
  }
  try {
    return await startAgent({
      host: options.host,
      port: config.agentPort,
      token: config.token,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      advertise: options.advertise,
    });
  } catch (error) {
    if (!isAddressInUse(error)) {
      throw error;
    }
    console.error(
      `local peer port ${config.agentPort} is already in use; reusing the existing peer`,
    );
    return undefined;
  }
}

export async function startPeer(options: StartPeerOptions = {}): Promise<PeerRuntime> {
  const loaded = await loadConfig();
  const config: AppConfig = {
    ...loaded,
    token: options.token ?? loaded.token,
    deviceId: options.deviceId ?? loaded.deviceId,
    deviceName: options.deviceName ?? loaded.deviceName,
    agentPort: options.port ?? loaded.agentPort,
    peers: options.peers ?? loaded.peers,
  };

  const localAgent = await launchLocalAgent(config, options);
  const localPort = localAgent?.port ?? config.agentPort;
  const discovery = new DeviceDiscovery({
    peers: config.peers,
    localPort,
  });
  discovery.start();
  const registry = new DeviceRegistry(discovery, config.token);
  await delay(options.waitMs ?? 1_200);
  await registry.refresh();

  async function close(): Promise<void> {
    discovery.stop();
    await localAgent?.close();
  }

  return {
    config,
    registry,
    discovery,
    localAgent,
    localPort,
    close,
  };
}
