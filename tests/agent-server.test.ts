import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";
import {
  confirmPendingPair,
  memoryPairingStore,
  memoryPendingStore,
} from "../src/pairing.js";

describe("agent server", () => {
  it("exposes info and command execution behind the shared token", async () => {
    const token = "test-token-123";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-1",
      deviceName: "test-mac",
      advertise: false,
    });
    const client = new AgentClient("127.0.0.1", agent.port, token);
    const stranger = new AgentClient("127.0.0.1", agent.port, "wrong-token");

    try {
      assert.equal(await client.health(), true);
      const info = await client.info();
      assert.equal(info.id, "device-1");
      assert.equal(info.name, "test-mac");
      assert.equal(info.capabilities.exec, true);
      assert.equal(info.capabilities.control, true);
      assert.equal(info.capabilities.jobs, true);
      assert.equal(info.capabilities.files, true);
      assert.equal(info.capabilities.processes, true);
      assert.equal(info.capabilities.workspace, true);

      await assert.rejects(() => stranger.info(), /unauthorized/);

      const session = await client.createControlSession();
      const result = await client.exec(
        {
          command: process.execPath,
          args: ["-e", "process.stdout.write('pong')"],
          shell: false,
        },
        undefined,
        session.sessionId,
      );
      assert.equal(result.stdout, "pong");
      assert.equal(result.exitCode, 0);

      const job = await client.startJob(
        {
          command: process.execPath,
          args: ["-e", "process.stdout.write('job-ok')"],
          shell: false,
        },
        session.sessionId,
      );
      const finished = await client.waitJob(job.jobId, 5_000, session.sessionId);
      assert.equal(finished.job.exitCode, 0);
      const logs = await client.jobLogs(job.jobId, { stream: "stdout" }, session.sessionId);
      assert.match(logs.text, /job-ok/);
    } finally {
      await agent.close();
    }
  });

  it("allows the first LAN connection after a prompt and without a shared token", async () => {
    const prompts: string[] = [];
    const agent = await startAgent({
      port: 0,
      token: "server-token",
      deviceId: "device-1",
      deviceName: "test-mac",
      advertise: false,
      onFirstPair: (peer) => {
        prompts.push(`${peer.name}:${peer.id}`);
      },
    });
    const peer = new AgentClient("127.0.0.1", agent.port, "other-token", {
      deviceId: "device-2",
      deviceName: "peer-linux",
    });
    const stranger = new AgentClient("127.0.0.1", agent.port, "wrong-token");

    try {
      await assert.rejects(() => peer.info(), /unauthorized/);
      await assert.rejects(() => stranger.pair(), /Cannot pair without a local device identity/);

      const paired = await peer.pair();
      assert.equal(paired.token, "server-token");
      assert.deepEqual(prompts, ["peer-linux:device-2"]);

      const info = await peer.info();
      assert.equal(info.id, "device-1");

      await peer.pair();
      assert.deepEqual(prompts, ["peer-linux:device-2"]);
      await assert.rejects(() => stranger.info(), /unauthorized/);
    } finally {
      await agent.close();
    }
  });

  it("requires a matching 6-digit code before whitelist pairing completes", async () => {
    const prompts: Array<{ id: string; code?: string }> = [];
    const pairingStore = memoryPairingStore();
    const pendingStore = memoryPendingStore();
    const agent = await startAgent({
      port: 0,
      token: "server-token",
      deviceId: "device-1",
      deviceName: "test-mac",
      advertise: false,
      accessMode: "whitelist",
      pairingStore,
      pendingStore,
      onFirstPair: (peer) => {
        prompts.push({ id: peer.id, code: peer.code });
      },
    });
    const peer = new AgentClient("127.0.0.1", agent.port, "other-token", {
      deviceId: "device-2",
      deviceName: "peer-linux",
    });

    try {
      await assert.rejects(() => peer.pair(), /pairing confirmation required: \d{6}/);
      assert.equal(prompts.length, 1);
      const code = prompts[0]?.code;
      assert.match(code ?? "", /^\d{6}$/);
      await assert.rejects(() => peer.info(), /unauthorized/);

      await confirmPendingPair(code ?? "", { pairingStore, pendingStore });
      const paired = await peer.pair();
      assert.equal(paired.token, "server-token");
      assert.equal((await peer.info()).id, "device-1");
    } finally {
      await agent.close();
    }
  });
});
