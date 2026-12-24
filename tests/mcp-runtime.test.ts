import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startMcpRuntime } from "../src/mcp-server.js";

describe("mcp runtime", () => {
  it("discovers the local agent and can run a command plus screenshot", async () => {
    const previousPort = process.env.MPC_AGENT_PORT;
    process.env.MPC_AGENT_PORT = "17990";
    const runtime = await startMcpRuntime();
    try {
      const devices = await runtime.registry.refresh();
      const local = devices.find((device) => device.authorized && device.online);
      assert.ok(local, "expected the local device agent to be discoverable");

      const selected = runtime.registry.select(local.id);
      const command = await runtime.registry.clientFor(selected).exec({
        command: process.execPath,
        args: ["-e", "process.stdout.write('mcp-ok')"],
        shell: false,
      });
      assert.equal(command.stdout, "mcp-ok");

      const shot = await runtime.registry.clientFor(selected).screenshot();
      assert.ok(shot.bytes > 0);
    } finally {
      await runtime.close();
      if (previousPort === undefined) {
        delete process.env.MPC_AGENT_PORT;
      } else {
        process.env.MPC_AGENT_PORT = previousPort;
      }
    }
  });
});
