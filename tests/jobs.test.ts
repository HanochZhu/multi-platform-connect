import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JobStore } from "../src/jobs.js";

async function withStore(run: (store: JobStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mpc-jobs-"));
  const store = new JobStore(dir);
  try {
    await run(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForLog(
  store: JobStore,
  jobId: string,
  needle: string,
  timeoutMs = 3_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logs = await store.logs(jobId, { stream: "stdout" });
    if (logs.text.includes(needle)) {
      return true;
    }
    await delay(40);
  }
  return false;
}

describe("background jobs", () => {
  it("starts a job, streams logs, and returns the exit code", async () => {
    await withStore(async (store) => {
      const job = await store.start({
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write('start\\n'); setTimeout(() => { process.stdout.write('done\\n'); process.stderr.write('warn\\n'); }, 200);",
        ],
        shell: false,
      });
      assert.equal(job.status, "running");
      assert.ok(job.pid);
      assert.equal(await waitForLog(store, job.jobId, "start"), true);

      const finished = await store.wait(job.jobId, 5_000);
      assert.equal(finished.completed, true);
      assert.equal(finished.job.status, "exited");
      assert.equal(finished.job.exitCode, 0);
      assert.match(finished.logs.text, /done/);

      const stdout = await store.logs(job.jobId, { stream: "stdout" });
      const stderr = await store.logs(job.jobId, { stream: "stderr" });
      const combined = await store.logs(job.jobId, { stream: "combined" });
      assert.match(combined.text, /start/);
      assert.match(combined.text, /done/);
      assert.match(`${stdout.text}${stderr.text}${combined.text}`, /warn/);
      assert.equal(combined.eof, true);

      const status = await store.inspect(job.jobId);
      assert.equal(status.alive, false);
      assert.ok(status.pid);
      assert.match(status.recentOutput, /done/);
    });
  });

  it("keeps the tail of logs larger than the old 512KB command cap", async () => {
    await withStore(async (store) => {
      const job = await store.start({
        command: process.execPath,
        args: ["-e", "process.stdout.write('HEAD-' + 'x'.repeat(600000) + '-TAIL-MARKER');"],
        shell: false,
      });
      const finished = await store.wait(job.jobId, 5_000);
      assert.equal(finished.job.exitCode, 0);
      assert.ok(finished.job.stdoutBytes > 512 * 1024);

      const tail = await store.logs(job.jobId, { stream: "stdout", tailBytes: 64 });
      assert.match(tail.text, /TAIL-MARKER/);
      assert.equal(tail.text.includes("HEAD-"), false);
    });
  });

  it("stops a long-running job", async () => {
    await withStore(async (store) => {
      const job = await store.start({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        shell: false,
      });
      const stopped = await store.stop(job.jobId);
      assert.equal(stopped.status, "stopped");
      assert.ok(stopped.endedAt);
    });
  });

  it("returns status and latest logs when wait times out", async () => {
    await withStore(async (store) => {
      const job = await store.start({
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write('still-running\\n'); setInterval(() => {}, 1000)",
        ],
        shell: false,
        pty: false,
      });
      assert.equal(await waitForLog(store, job.jobId, "still-running"), true);
      const waited = await store.wait(job.jobId, 200);
      assert.equal(waited.timedOut, true);
      assert.equal(waited.completed, false);
      assert.equal(waited.job.status, "running");
      assert.equal(waited.job.alive, true);
      assert.match(waited.logs.text, /still-running/);
      const events = store.drainEvents();
      assert.equal(events.events.length, 0);
      await store.stop(job.jobId);
      const completed = store.drainEvents();
      assert.equal(completed.events[0]?.jobId, job.jobId);
    });
  });

  it("writes stdin to a running job", async () => {
    await withStore(async (store) => {
      const job = await store.start({
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.setEncoding('utf8'); process.stdin.on('data', (chunk) => { process.stdout.write('got:' + chunk); process.exit(0); });",
        ],
        shell: false,
        pty: false,
      });
      await store.writeStdin(job.jobId, { data: "ping\n" });
      const finished = await store.wait(job.jobId, 5_000);
      assert.equal(finished.job.exitCode, 0);
      assert.match(finished.logs.text, /got:ping/);
    });
  });
});
