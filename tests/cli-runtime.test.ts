import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_CLI_WAIT_MS,
  KNOWN_DEVICE_WAIT_MS,
  cliDiscoveryWaitMs,
  isKnownCliDevice,
} from "../src/cli-runtime.js";
import type { AppConfig } from "../src/config.js";

const config: AppConfig = {
  token: "token",
  deviceId: "local-device",
  deviceName: "mac",
  agentPort: 17890,
  peers: ["10.86.97.2:17890"],
  pairedPeers: ["windows-device"],
  peerTokens: { "windows-device": "peer-token" },
  accessMode: "all",
  pendingPairs: [],
};

describe("cli discovery wait", () => {
  it("keeps the long wait when no device id is given", () => {
    assert.equal(cliDiscoveryWaitMs(undefined, config), DEFAULT_CLI_WAIT_MS);
    assert.equal(isKnownCliDevice(undefined, config), false);
  });

  it("drops below 200ms when --device is already known", () => {
    assert.ok(KNOWN_DEVICE_WAIT_MS < 200);
    assert.equal(cliDiscoveryWaitMs("local-device", config), KNOWN_DEVICE_WAIT_MS);
    assert.equal(cliDiscoveryWaitMs("windows-device", config), KNOWN_DEVICE_WAIT_MS);
  });

  it("keeps the long wait for an unknown device id", () => {
    assert.equal(cliDiscoveryWaitMs("unknown-device", config), DEFAULT_CLI_WAIT_MS);
  });
});
