import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentClient } from "../src/client.js";
import { startPeer, type PeerRuntime } from "../src/peer.js";

const TOKEN = "peer-token";

async function startTestPeer(
  id: string,
  options: {
    peers?: string[];
    token?: string;
    accessMode?: "all" | "whitelist";
    onFirstPair?: (peer: { id: string; code?: string }) => void;
    onPairingCode?: (peer: { id: string; code?: string }) => void;
  } = {},
): Promise<PeerRuntime> {
  return startPeer({
    port: 0,
    token: options.token ?? TOKEN,
    deviceId: id,
    deviceName: id,
    advertise: false,
    peers: options.peers ?? [],
    waitMs: 0,
    persistPairing: false,
    discoverLan: false,
    accessMode: options.accessMode ?? "all",
    onFirstPair: options.onFirstPair ?? (() => undefined),
    onPairingCode: options.onPairingCode ?? (() => undefined),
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
  const client = clientFor(runtime, deviceId);
  const session = await client.createControlSession();
  try {
    const result = await client.exec(
      {
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(marker)})`],
        shell: false,
      },
      undefined,
      session.sessionId,
    );
    return result.stdout;
  } finally {
    await client.endControlSession(session.sessionId).catch(() => undefined);
  }
}

function collectCodes(
  codes: Map<string, string>,
  side: string,
): (peer: { id: string; code?: string }) => void {
  return (peer) => {
    if (peer.code) {
      codes.set(`${side}:${peer.id}`, peer.code);
    }
  };
}

describe("equal peers", () => {
  it("lets each peer control the other", async () => {
    const peerA = await startTestPeer("peer-a");
    const peerB = await startTestPeer("peer-b", { peers: [`127.0.0.1:${peerA.localPort}`] });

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

  it("pairs on first connection when the peers do not share a token", async () => {
    const prompts: string[] = [];
    const onFirstPair = (peer: { id: string }) => {
      prompts.push(peer.id);
    };
    const peerA = await startTestPeer("peer-a", { token: "token-a", onFirstPair });
    const peerB = await startTestPeer("peer-b", {
      token: "token-b",
      peers: [`127.0.0.1:${peerA.localPort}`],
      onFirstPair,
    });

    try {
      peerA.discovery.addPeer("127.0.0.1", peerB.localPort);
      const devicesOnA = await peerA.registry.refresh();
      const devicesOnB = await peerB.registry.refresh();

      assert.equal(devicesOnA.some((device) => device.id === "peer-b" && device.authorized), true);
      assert.equal(devicesOnB.some((device) => device.id === "peer-a" && device.authorized), true);
      assert.equal(prompts.includes("peer-a"), true);
      assert.equal(prompts.includes("peer-b"), true);

      assert.equal(await execMarker(peerA, "peer-b", "paired-from-a"), "paired-from-a");
      assert.equal(await execMarker(peerB, "peer-a", "paired-from-b"), "paired-from-b");
    } finally {
      await peerA.close();
      await peerB.close();
    }
  });

  it("shows the same 6-digit code on both sides before whitelist pairing", async () => {
    const incoming = new Map<string, string>();
    const outgoing = new Map<string, string>();
    const peerA = await startTestPeer("peer-a", {
      token: "token-a",
      accessMode: "whitelist",
      onFirstPair: collectCodes(incoming, "a"),
      onPairingCode: collectCodes(outgoing, "a"),
    });
    const peerB = await startTestPeer("peer-b", {
      token: "token-b",
      accessMode: "whitelist",
      peers: [`127.0.0.1:${peerA.localPort}`],
      onFirstPair: collectCodes(incoming, "b"),
      onPairingCode: collectCodes(outgoing, "b"),
    });

    try {
      peerA.discovery.addPeer("127.0.0.1", peerB.localPort);
      const pendingOnA = await peerA.registry.refresh();
      const pendingOnB = await peerB.registry.refresh();
      assert.equal(pendingOnA.some((device) => device.id === "peer-b" && device.authorized), false);
      assert.equal(pendingOnB.some((device) => device.id === "peer-a" && device.authorized), false);

      const codeOnB = incoming.get("b:peer-a");
      const codeOnA = incoming.get("a:peer-b");
      assert.match(codeOnB ?? "", /^\d{6}$/);
      assert.match(codeOnA ?? "", /^\d{6}$/);
      assert.equal(outgoing.get("a:peer-b"), codeOnB);
      assert.equal(outgoing.get("b:peer-a"), codeOnA);

      await peerB.confirmPair(codeOnB ?? "");
      await peerA.confirmPair(codeOnA ?? "");

      const devicesOnA = await peerA.registry.refresh();
      const devicesOnB = await peerB.registry.refresh();
      assert.equal(devicesOnA.some((device) => device.id === "peer-b" && device.authorized), true);
      assert.equal(devicesOnB.some((device) => device.id === "peer-a" && device.authorized), true);
      assert.equal(await execMarker(peerA, "peer-b", "whitelist-ok"), "whitelist-ok");
    } finally {
      await peerA.close();
      await peerB.close();
    }
  });
});
