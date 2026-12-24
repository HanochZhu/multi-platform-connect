import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";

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

      await assert.rejects(() => stranger.info(), /unauthorized/);

      const result = await client.exec({
        command: process.execPath,
        args: ["-e", "process.stdout.write('pong')"],
        shell: false,
      });
      assert.equal(result.stdout, "pong");
      assert.equal(result.exitCode, 0);
    } finally {
      await agent.close();
    }
  });
});
