import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startAgent } from "../src/agent-server.js";
import { DeviceDiscovery } from "../src/discovery.js";
import { DeviceRegistry } from "../src/registry.js";

describe("device registry", () => {
  it("lists a local agent and can select it for later calls", async () => {
    const token = "registry-token";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-registry",
      deviceName: "registry-device",
      advertise: false,
    });
    const discovery = new DeviceDiscovery({ localPort: agent.port, lan: false });
    discovery.start();
    const registry = new DeviceRegistry(discovery, {
      token,
      deviceId: "device-registry",
      deviceName: "registry-device",
    });

    try {
      const devices = await registry.refresh();
      assert.equal(devices.length, 1);
      assert.equal(devices[0]?.id, "device-registry");
      assert.equal(devices[0]?.authorized, true);

      const selected = registry.select("device-registry");
      assert.equal(selected.name, "registry-device");
      assert.equal(registry.resolve().id, "device-registry");
    } finally {
      discovery.stop();
      await agent.close();
    }
  });
});
