import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";

describe("agent workflow features", () => {
  it("keeps cwd and env on the control session and isolates jobs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mpc-features-"));
    const token = "features-token";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-features",
      deviceName: "features-mac",
      advertise: false,
      dataDir: dir,
    });
    const client = new AgentClient("127.0.0.1", agent.port, token, {
      deviceId: "controller-a",
      deviceName: "chat-a",
    });
    const other = new AgentClient("127.0.0.1", agent.port, token, {
      deviceId: "controller-b",
      deviceName: "chat-b",
    });

    try {
      const first = await client.createControlSession();
      const second = await other.createControlSession();
      await client.shellCd(dir, first.sessionId);
      await client.shellEnv({ MPC_FEATURE_FLAG: "yes" }, [], first.sessionId);

      const pwd = await client.exec(
        {
          command: process.execPath,
          args: ["-e", "process.stdout.write(process.cwd() + '|' + (process.env.MPC_FEATURE_FLAG || ''))"],
          shell: false,
        },
        undefined,
        first.sessionId,
      );
      assert.match(pwd.stdout, new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\|yes`));

      const job = await client.startJob(
        {
          command: process.execPath,
          args: ["-e", "process.stdout.write('owned-by-a')"],
          shell: false,
          pty: false,
        },
        first.sessionId,
      );
      await assert.rejects(() => other.getJob(job.jobId, second.sessionId), /Unknown job/);
      const listed = await other.listJobs(second.sessionId);
      assert.equal(listed.jobs.some((item) => item.jobId === job.jobId), false);

      const occupancy = await client.listControlSessions();
      assert.equal(occupancy.sessions.length, 2);
      assert.equal(occupancy.jobs.some((item) => item.jobId === job.jobId), true);

      const finished = await client.waitJob(job.jobId, 5_000, first.sessionId);
      assert.equal(finished.completed, true);
      const events = await client.jobEvents(first.sessionId);
      assert.equal(events.events.some((event) => event.jobId === job.jobId), true);
    } finally {
      await agent.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes, globs, and greps remote files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mpc-search-"));
    const token = "search-token";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-search",
      deviceName: "search-mac",
      advertise: false,
      dataDir: dir,
    });
    const client = new AgentClient("127.0.0.1", agent.port, token);

    try {
      const session = await client.createControlSession();
      await writeFile(path.join(dir, "notes.txt"), "alpha\nneedle-line\nomega\n");
      await client.writeFile(
        { path: path.join(dir, "out", "config.json"), content: '{"ok":true}\n' },
        session.sessionId,
      );
      const written = await client.readFile(
        { path: path.join(dir, "out", "config.json") },
        session.sessionId,
      );
      assert.match(written.content, /"ok":true/);

      const globbed = await client.globFiles(
        { path: dir, pattern: "**/*.txt" },
        session.sessionId,
      );
      assert.equal(globbed.matches.some((entry) => entry.name === "notes.txt"), true);

      const grepped = await client.grepFiles(
        { path: dir, pattern: "needle-line", glob: "*.txt" },
        session.sessionId,
      );
      assert.equal(grepped.matches[0]?.text, "needle-line");
      await client.endControlSession(session.sessionId);
    } finally {
      await agent.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
