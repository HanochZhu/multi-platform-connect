import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const mpcBin = fileURLToPath(new URL("../bin/mpc.js", import.meta.url));

function runMpc(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mpcBin, ...args], {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      resolve({ code, stderr });
    });
  });
}

describe("mpc cli", () => {
  it("prints help under the mpc short name", async () => {
    const result = await runMpc(["--help"]);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /multi-platform-connect \(mpc\)/);
    assert.match(result.stderr, /mpc agent/);
    assert.match(result.stderr, /mpc devices/);
    assert.match(result.stderr, /mpc update/);
    assert.match(result.stderr, /mpc shell --device id/);
  });
});
