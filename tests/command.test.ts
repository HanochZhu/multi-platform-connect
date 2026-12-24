import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCommand } from "../src/command.js";

describe("runCommand", () => {
  it("returns stdout, stderr, and the invoked parameters", async () => {
    const result = await runCommand({
      command: process.execPath,
      args: ["-e", "process.stdout.write('ok'); process.stderr.write('warn')"],
      shell: false,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "ok");
    assert.equal(result.stderr, "warn");
    assert.equal(result.command, process.execPath);
    assert.deepEqual(result.args, [
      "-e",
      "process.stdout.write('ok'); process.stderr.write('warn')",
    ]);
    assert.equal(result.shell, false);
    assert.equal(result.timedOut, false);
  });

  it("marks timed out commands", async () => {
    const result = await runCommand({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      shell: false,
      timeoutMs: 1000,
    });
    assert.equal(result.timedOut, true);
  });
});
