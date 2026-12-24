import { setTimeout as delay } from "node:timers/promises";
import type { AppConfig } from "./config.js";
import type { PeerRuntime } from "./peer.js";

export const DEFAULT_CLI_WAIT_MS = 1_500;
export const KNOWN_DEVICE_WAIT_MS = 150;
export const DISCOVERY_RETRY_WAIT_MS = 200;

export function isKnownCliDevice(deviceId: string | undefined, config: AppConfig): boolean {
  if (!deviceId) {
    return false;
  }
  return (
    deviceId === config.deviceId ||
    config.pairedPeers.includes(deviceId) ||
    Boolean(config.peerTokens[deviceId])
  );
}

export function cliDiscoveryWaitMs(deviceId: string | undefined, config: AppConfig): number {
  return isKnownCliDevice(deviceId, config) ? KNOWN_DEVICE_WAIT_MS : DEFAULT_CLI_WAIT_MS;
}

export async function refreshUntilDevice(
  runtime: PeerRuntime,
  deviceId: string,
): Promise<void> {
  if (runtime.registry.get(deviceId)?.online) {
    return;
  }
  await delay(DISCOVERY_RETRY_WAIT_MS);
  await runtime.registry.refresh();
}
