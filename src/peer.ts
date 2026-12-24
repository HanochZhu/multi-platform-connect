import { setTimeout as delay } from "node:timers/promises";
import { startAgent, type RunningAgent } from "./agent-server.js";
import { loadConfig, loadStoredConfig, saveConfig, type AppConfig } from "./config.js";
import { DeviceDiscovery } from "./discovery.js";
import {
  confirmPendingPair,
  loadAccessMode,
  pairingStores,
  promptFirstConnection,
  type PairingNotifier,
  type PairingStores,
} from "./pairing.js";
import type { AccessMode, PendingPair } from "./protocol.js";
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
  persistPairing?: boolean;
  discoverLan?: boolean;
  accessMode?: AccessMode;
  onFirstPair?: PairingNotifier;
  onPairingCode?: PairingNotifier;
}

export interface PeerRuntime {
  config: AppConfig;
  registry: DeviceRegistry;
  discovery: DeviceDiscovery;
  localAgent?: RunningAgent;
  localPort: number;
  confirmPair: (code: string) => Promise<PendingPair>;
  close: () => Promise<void>;
}

function isAddressInUse(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EADDRINUSE";
}

function pairingPrompt(persistPairing: boolean): PairingNotifier {
  return (peer) => promptFirstConnection(peer, { desktop: persistPairing });
}

async function launchLocalAgent(
  config: AppConfig,
  options: StartPeerOptions,
  stores: PairingStores,
): Promise<RunningAgent | undefined> {
  if (options.startLocalAgent === false || process.env.MPC_NO_LOCAL_AGENT === "1") {
    return undefined;
  }
  const persistPairing = options.persistPairing !== false;
  try {
    return await startAgent({
      host: options.host,
      port: config.agentPort,
      token: config.token,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      advertise: options.advertise,
      pairingStore: stores.pairingStore,
      pendingStore: stores.pendingStore,
      accessMode: options.accessMode ?? config.accessMode,
      getAccessMode: persistPairing
        ? () => options.accessMode ?? loadAccessMode()
        : undefined,
      onFirstPair: options.onFirstPair ?? pairingPrompt(persistPairing),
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
  const persistPairing = options.persistPairing !== false;
  const loaded = await loadConfig();
  const config: AppConfig = {
    ...loaded,
    token: options.token ?? loaded.token,
    deviceId: options.deviceId ?? loaded.deviceId,
    deviceName: options.deviceName ?? loaded.deviceName,
    agentPort: options.port ?? loaded.agentPort,
    peers: options.peers ?? loaded.peers,
    accessMode: options.accessMode ?? loaded.accessMode,
  };
  const stores = pairingStores(persistPairing);

  const localAgent = await launchLocalAgent(config, options, stores);
  const localPort = localAgent?.port ?? config.agentPort;
  const discovery = new DeviceDiscovery({
    peers: config.peers,
    localPort,
    lan: options.discoverLan,
  });
  discovery.start();
  const registry = new DeviceRegistry(discovery, {
    token: config.token,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    peerTokens: { ...config.peerTokens },
    savePeerToken: async (deviceId, token) => {
      config.peerTokens[deviceId] = token;
      if (!persistPairing) {
        return;
      }
      const latest = await loadStoredConfig();
      latest.peerTokens[deviceId] = token;
      await saveConfig(latest);
    },
    onPairingCode: options.onPairingCode ?? pairingPrompt(persistPairing),
  });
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
    confirmPair: (code) => confirmPendingPair(code, stores),
    close,
  };
}
