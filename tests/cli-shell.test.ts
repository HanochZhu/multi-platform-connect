import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startAgent } from "../src/agent-server.js";
import { loadConfig } from "../src/config.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const mpcBin = fileURLToPath(new URL("../bin/mpc.js", import.meta.url));

function runMpc(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mpcBin, ...args], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function execArgs(deviceId: string, marker: string): string[] {
  return [
    "exec",
    "--device",
    deviceId,
    "--",
    process.execPath,
    "-e",
    `process.stdout.write(${JSON.stringify(marker)})`,
  ];
}

function waitForStdout(
  child: ReturnType<typeof spawn>,
  pattern: RegExp,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${pattern}: ${stdout}\n${stderr}`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (pattern.test(stdout)) {
        clearTimeout(timer);
        resolve(stdout);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`mpc shell exited ${code}: ${stdout}\n${stderr}`));
    });
  });
}

describe("mpc shell", () => {
  it("reuses one control session for later exec and job logs", async () => {
    const config = await loadConfig();
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mpc-shell-"));
    const agent = await startAgent({
      port: 0,
      token: config.token,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      advertise: false,
      dataDir,
    });
    const env = {
      ...process.env,
      MPC_AGENT_PORT: String(agent.port),
      MPC_DATA_DIR: dataDir,
      MPC_NO_AUTO_UPDATE: "1",
      MPC_NO_LOCAL_AGENT: "1",
    };
    const shell = spawn(process.execPath, [mpcBin, "shell", "--device", config.deviceId], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      const readyText = await waitForStdout(shell, /"sessionId"/);
      const ready = JSON.parse(readyText) as { sessionId?: string; deviceId?: string };
      assert.ok(ready.sessionId);
      assert.equal(ready.deviceId, config.deviceId);

      const first = await runMpc(execArgs(config.deviceId, "shell-a"), env);
      assert.equal(first.code, 0, first.stderr);
      const firstPayload = JSON.parse(first.stdout) as {
        sessionId?: string;
        result?: { stdout?: string };
      };
      assert.equal(firstPayload.sessionId, ready.sessionId);
      assert.equal(firstPayload.result?.stdout, "shell-a");

      const second = await runMpc(execArgs(config.deviceId, "shell-b"), env);
      const secondPayload = JSON.parse(second.stdout) as {
        sessionId?: string;
        result?: { stdout?: string };
      };
      assert.equal(secondPayload.sessionId, ready.sessionId);
      assert.equal(secondPayload.result?.stdout, "shell-b");

      const started = await runMpc(
        [
          "job",
          "start",
          "--device",
          config.deviceId,
          "--",
          process.execPath,
          "-e",
          "process.stdout.write('shell-job')",
        ],
        env,
      );
      assert.equal(started.code, 0, started.stderr);
      const job = JSON.parse(started.stdout) as { jobId?: string };
      assert.ok(job.jobId);

      const logs = await runMpc(
        ["job", "logs", "--device", config.deviceId, "--id", job.jobId, "--tail", "2000"],
        env,
      );
      assert.equal(logs.code, 0, logs.stderr);
      const logPayload = JSON.parse(logs.stdout) as { text?: string };
      assert.match(logPayload.text ?? "", /shell-job/);
    } finally {
      shell.kill("SIGTERM");
      await agent.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
