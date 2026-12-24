import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startAgent, type RunningAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";
import { downloadPath, uploadPath } from "../src/transfer.js";

async function withAgent(
  name: string,
  run: (client: AgentClient, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), `mpc-${name}-`));
  const token = `${name}-token`;
  const agent: RunningAgent = await startAgent({
    port: 0,
    token,
    deviceId: `device-${name}`,
    deviceName: `${name}-mac`,
    advertise: false,
    dataDir: dir,
  });
  const client = new AgentClient("127.0.0.1", agent.port, token);
  try {
    await run(client, dir);
  } finally {
    await agent.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("files and processes", () => {
  it("uploads, reads, lists, and downloads files through the peer API", async () => {
    await withAgent("files", async (client, dir) => {
      const localDir = path.join(dir, "local");
      const remoteDir = path.join(dir, "remote");
      const downloadDir = path.join(dir, "download");
      const session = await client.createControlSession();
      await client.mkdirRemote(localDir, session.sessionId);

      const payload = Buffer.from([0, 1, 2, 255, 10, 13, 0, 42]);
      await writeFile(path.join(dir, "blob.bin"), payload);
      await writeFile(path.join(dir, "note.txt"), "hello-artifact\nsecond-line\n");

      const uploaded = await uploadPath(
        client,
        session.sessionId,
        path.join(dir, "blob.bin"),
        path.join(remoteDir, "blob.bin"),
      );
      assert.equal(uploaded.files, 1);

      await uploadPath(
        client,
        session.sessionId,
        path.join(dir, "note.txt"),
        path.join(remoteDir, "logs", "note.txt"),
      );

      const listing = await client.listDir(remoteDir, session.sessionId);
      assert.equal(
        listing.entries.some((entry) => entry.name === "blob.bin"),
        true,
      );
      assert.equal(
        listing.entries.some((entry) => entry.name === "logs" && entry.type === "directory"),
        true,
      );

      const text = await client.readFile(
        { path: path.join(remoteDir, "logs", "note.txt") },
        session.sessionId,
      );
      assert.equal(text.encoding, "utf8");
      assert.match(text.content, /hello-artifact/);

      const binary = await client.readFile(
        { path: path.join(remoteDir, "blob.bin"), encoding: "base64" },
        session.sessionId,
      );
      assert.deepEqual(Buffer.from(binary.content, "base64"), payload);

      const downloaded = await downloadPath(client, session.sessionId, remoteDir, downloadDir);
      assert.equal(downloaded.files, 2);
      assert.deepEqual(await readFile(path.join(downloadDir, "blob.bin")), payload);
      assert.match(await readFile(path.join(downloadDir, "logs", "note.txt"), "utf8"), /second-line/);
      await client.endControlSession(session.sessionId);
    });
  });

  it("lists processes and can stop a spawned test process", async () => {
    await withAgent("proc", async (client) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      try {
        const session = await client.createControlSession();
        const listed = await client.listProcesses(undefined, session.sessionId);
        assert.equal(
          listed.processes.some((item) => item.pid === process.pid),
          true,
        );
        assert.equal(
          listed.processes.some((item) => item.pid === child.pid),
          true,
        );

        const killed = await client.killProcess(
          { pid: child.pid ?? 0, tree: true, force: true },
          session.sessionId,
        );
        assert.equal(killed.ok, true);
        await new Promise((resolve) => child.once("exit", resolve));
        const after = await client.listProcesses(undefined, session.sessionId);
        assert.equal(
          after.processes.some((item) => item.pid === child.pid),
          false,
        );
        await client.endControlSession(session.sessionId);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    });
  });
});
