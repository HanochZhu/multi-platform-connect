import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentClient } from "../src/client.js";
import { startPeer, type PeerRuntime } from "../src/peer.js";

const TOKEN = "peer-token";

async function startTestPeer(id: string, peers: string[] = []): Promise<PeerRuntime> {
  return startPeer({
    port: 0,
    token: TOKEN,
    deviceId: id,
    deviceName: id,
    advertise: false,
    peers,
    waitMs: 0,
  });
}

function clientFor(runtime: PeerRuntime, deviceId: string): AgentClient {
  return runtime.registry.clientFor(runtime.registry.select(deviceId));
}

async function execMarker(
  runtime: PeerRuntime,
  deviceId: string,
  marker: string,
): Promise<string> {
  const result = await clientFor(runtime, deviceId).exec({
    command: process.execPath,
    args: ["-e", `process.stdout.write(${JSON.stringify(marker)})`],
    shell: false,
  });
  return result.stdout;
}

describe("equal peers", () => {
  it("lets each peer control the other", async () => {
    const peerA = await startTestPeer("peer-a");
    const peerB = await startTestPeer("peer-b", [`127.0.0.1:${peerA.localPort}`]);

    try {
      peerA.discovery.addPeer("127.0.0.1", peerB.localPort);
      const devicesOnA = await peerA.registry.refresh();
      const devicesOnB = await peerB.registry.refresh();

      assert.equal(devicesOnA.some((device) => device.id === "peer-b" && device.authorized), true);
      assert.equal(devicesOnB.some((device) => device.id === "peer-a" && device.authorized), true);

      assert.equal(await execMarker(peerA, "peer-b", "from-a"), "from-a");
      assert.equal(await execMarker(peerB, "peer-a", "from-b"), "from-b");

      const infoA = await clientFor(peerB, "peer-a").info();
      const infoB = await clientFor(peerA, "peer-b").info();
      assert.equal(infoA.capabilities.control, true);
      assert.equal(infoB.capabilities.control, true);
    } finally {
      await peerA.close();
      await peerB.close();
    }
  });
});
