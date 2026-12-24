import { randomInt } from "node:crypto";
import { loadStoredConfig, saveConfig, type AppConfig } from "./config.js";
import { notifyDesktop } from "./notify.js";
import type { AccessMode, PairRequest, PendingPair } from "./protocol.js";

export const PAIRING_CODE_TTL_MS = 10 * 60_000;

export interface PairingPeer {
  id: string;
  name: string;
  address?: string;
  code?: string;
  role?: "incoming" | "outgoing";
}

export interface PairingStore {
  isPaired(deviceId: string): Promise<boolean>;
  remember(deviceId: string): Promise<void>;
}

export interface PendingPairStore {
  list(): Promise<PendingPair[]>;
  getByDevice(deviceId: string): Promise<PendingPair | undefined>;
  getByCode(code: string): Promise<PendingPair | undefined>;
  upsert(pending: PendingPair): Promise<void>;
  remove(deviceId: string): Promise<void>;
}

export type PairingNotifier = (peer: PairingPeer) => Promise<void> | void;

export interface PairingStores {
  pairingStore: PairingStore;
  pendingStore: PendingPairStore;
}

async function updateConfig(update: (config: AppConfig) => boolean): Promise<void> {
  const config = await loadStoredConfig();
  if (!update(config)) {
    return;
  }
  await saveConfig(config);
}

export function memoryPairingStore(): PairingStore {
  const paired = new Set<string>();
  return {
    async isPaired(deviceId) {
      return paired.has(deviceId);
    },
    async remember(deviceId) {
      paired.add(deviceId);
    },
  };
}

export function memoryPendingStore(): PendingPairStore {
  const pending = new Map<string, PendingPair>();
  return {
    async list() {
      return [...pending.values()];
    },
    async getByDevice(deviceId) {
      return pending.get(deviceId);
    },
    async getByCode(code) {
      return [...pending.values()].find((item) => item.code === code);
    },
    async upsert(entry) {
      pending.set(entry.deviceId, entry);
    },
    async remove(deviceId) {
      pending.delete(deviceId);
    },
  };
}

export function configPairingStore(): PairingStore {
  return {
    async isPaired(deviceId) {
      return (await loadStoredConfig()).pairedPeers.includes(deviceId);
    },
    async remember(deviceId) {
      await updateConfig((config) => {
        if (config.pairedPeers.includes(deviceId)) {
          return false;
        }
        config.pairedPeers.push(deviceId);
        return true;
      });
    },
  };
}

export function configPendingStore(): PendingPairStore {
  return {
    async list() {
      return (await loadStoredConfig()).pendingPairs;
    },
    async getByDevice(deviceId) {
      return (await loadStoredConfig()).pendingPairs.find((item) => item.deviceId === deviceId);
    },
    async getByCode(code) {
      return (await loadStoredConfig()).pendingPairs.find((item) => item.code === code);
    },
    async upsert(entry) {
      await updateConfig((config) => {
        config.pendingPairs = [
          ...config.pendingPairs.filter((item) => item.deviceId !== entry.deviceId),
          entry,
        ];
        return true;
      });
    },
    async remove(deviceId) {
      await updateConfig((config) => {
        config.pendingPairs = config.pendingPairs.filter((item) => item.deviceId !== deviceId);
        return true;
      });
    },
  };
}

export function pairingStores(persist: boolean): PairingStores {
  if (persist) {
    return {
      pairingStore: configPairingStore(),
      pendingStore: configPendingStore(),
    };
  }
  return {
    pairingStore: memoryPairingStore(),
    pendingStore: memoryPendingStore(),
  };
}

export async function loadAccessMode(): Promise<AccessMode> {
  return (await loadStoredConfig()).accessMode;
}

export function generatePairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function createPendingPair(request: PairRequest, address?: string): PendingPair {
  return {
    deviceId: request.deviceId,
    deviceName: request.deviceName,
    address,
    code: generatePairingCode(),
    createdAt: new Date().toISOString(),
  };
}

export function isPendingFresh(pending: PendingPair, now = Date.now()): boolean {
  const created = Date.parse(pending.createdAt);
  return Number.isFinite(created) && now - created < PAIRING_CODE_TTL_MS;
}

export async function confirmPendingPair(code: string, stores: PairingStores): Promise<PendingPair> {
  const pending = await stores.pendingStore.getByCode(code);
  if (!pending || !isPendingFresh(pending)) {
    throw new Error(`No pending pairing for code ${code}`);
  }
  await stores.pairingStore.remember(pending.deviceId);
  await stores.pendingStore.remove(pending.deviceId);
  return pending;
}

export function normalizeAddress(address: string | undefined): string | undefined {
  return address?.replace(/^::ffff:/i, "");
}

export function isPrivateAddress(address: string | undefined): boolean {
  const ip = normalizeAddress(address)?.toLowerCase();
  if (!ip) {
    return false;
  }
  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost") {
    return true;
  }
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) {
    return true;
  }
  const matched = ip.match(/^172\.(\d+)\./);
  if (matched) {
    const second = Number(matched[1]);
    if (second >= 16 && second <= 31) {
      return true;
    }
  }
  return ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:");
}

export function firstConnectionMessage(peer: PairingPeer): string {
  const from = peer.address ? ` from ${peer.address}` : "";
  const who = `${peer.name} (${peer.id})`;
  if (!peer.code) {
    return `first connection from ${who}${from}; allowing without token verification`;
  }
  if (peer.role === "outgoing") {
    return `connecting to ${who}${from}; verification code ${peer.code}; confirm the same code is shown on the other machine`;
  }
  return `first connection from ${who}${from}; verification code ${peer.code}; confirm with: mpc pair confirm ${peer.code}`;
}

export function promptFirstConnection(
  peer: PairingPeer,
  options: { desktop?: boolean } = {},
): void {
  const message = firstConnectionMessage(peer);
  console.error(message);
  if (options.desktop) {
    notifyDesktop("multi-platform-connect", message);
  }
}
