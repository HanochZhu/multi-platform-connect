import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startPeer } from "../src/peer.js";

describe("equal peers", () => {
  it("lets each peer control the other", async () => {
    const token = "peer-token";
    const peerA = await startPeer({
      port: 0,
      token,
      deviceId: "peer-a",
      deviceName: "peer-a",
      advertise: false,
      peers: [],
      waitMs: 0,
    });
    const peerB = await startPeer({
      port: 0,
      token,
      deviceId: "peer-b",
      deviceName: "peer-b",
      advertise: false,
      peers: [`127.0.0.1:${peerA.localPort}`],
      waitMs: 0,
    });

    try {
      peerA.discovery.addPeer("127.0.0.1", peerB.localPort);
      const devicesOnA = await peerA.registry.refresh();
      const devicesOnB = await peerB.registry.refresh();

      assert.equal(devicesOnA.some((device) => device.id === "peer-b" && device.authorized), true);
      assert.equal(devicesOnB.some((device) => device.id === "peer-a" && device.authorized), true);

      const fromA = await peerA.registry.clientFor(peerA.registry.select("peer-b")).exec({
        command: process.execPath,
        args: ["-e", "process.stdout.write('from-a')"],
        shell: false,
      });
      const fromB = await peerB.registry.clientFor(peerB.registry.select("peer-a")).exec({
        command: process.execPath,
        args: ["-e", "process.stdout.write('from-b')"],
        shell: false,
      });

      assert.equal(fromA.stdout, "from-a");
      assert.equal(fromB.stdout, "from-b");

      const infoA = await peerB.registry.clientFor(peerB.registry.select("peer-a")).info();
      const infoB = await peerA.registry.clientFor(peerA.registry.select("peer-b")).info();
      assert.equal(infoA.capabilities.control, true);
      assert.equal(infoB.capabilities.control, true);
    } finally {
      await peerA.close();
      await peerB.close();
    }
  });
});
