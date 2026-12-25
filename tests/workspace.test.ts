import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { startAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";
import { headsMatch, normalizeRepoUrl } from "../src/workspace.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "mpc-test",
      GIT_AUTHOR_EMAIL: "mpc-test@example.com",
      GIT_COMMITTER_NAME: "mpc-test",
      GIT_COMMITTER_EMAIL: "mpc-test@example.com",
    },
  });
  return stdout.toString().trim();
}

async function createRepoFixture(): Promise<{
  root: string;
  origin: string;
  checkout: string;
  firstSha: string;
  secondSha: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mpc-workspace-"));
  const origin = path.join(root, "demo-app.git");
  const checkout = path.join(root, "demo-app");
  await mkdir(origin);
  await mkdir(checkout);
  await git(origin, ["init", "--bare", "-b", "main"]);
  await git(checkout, ["init", "-b", "main"]);
  await git(checkout, ["remote", "add", "origin", origin]);
  await writeFile(path.join(checkout, ".gitignore"), "target/\n");
  await writeFile(path.join(checkout, "README.md"), "first\n");
  await git(checkout, ["add", ".gitignore", "README.md"]);
  await git(checkout, ["commit", "-m", "first"]);
  const firstSha = await git(checkout, ["rev-parse", "HEAD"]);
  await git(checkout, ["push", "-u", "origin", "main"]);
  await writeFile(path.join(checkout, "README.md"), "second\n");
  await git(checkout, ["add", "README.md"]);
  await git(checkout, ["commit", "-m", "second"]);
  const secondSha = await git(checkout, ["rev-parse", "HEAD"]);
  await git(checkout, ["push", "origin", "main"]);
  return {
    root: await realpath(root),
    origin: await realpath(origin),
    checkout: await realpath(checkout),
    firstSha,
    secondSha,
  };
}

describe("workspace helpers", () => {
  it("matches short and full SHAs and normalizes remotes", () => {
    assert.equal(headsMatch("c8289890b4aa", "c8289890b4"), true);
    assert.equal(headsMatch("7b1eec9c1c", "c8289890b4"), false);
    assert.equal(
      normalizeRepoUrl("git@github.com:HanochZhu/multi-platform-connect.git"),
      "github.com/hanochzhu/multi-platform-connect",
    );
    assert.equal(
      normalizeRepoUrl("https://github.com/HanochZhu/multi-platform-connect.git"),
      "github.com/hanochzhu/multi-platform-connect",
    );
  });
});

describe("workspace peer operations", () => {
  it("discovers, inspects, ensures an isolated worktree, and matches artifacts", async () => {
    const fixture = await createRepoFixture();
    const token = "workspace-token";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-workspace",
      deviceName: "workspace-mac",
      advertise: false,
      dataDir: fixture.root,
    });
    const client = new AgentClient("127.0.0.1", agent.port, token);

    try {
      const session = await client.createControlSession();
      await writeFile(path.join(fixture.checkout, "dirty.txt"), "do not touch\n");

      const discovered = await client.discoverWorkspace(
        { query: "demo-app", roots: [fixture.root] },
        session.sessionId,
      );
      const main = discovered.checkouts.find((item) => item.path === fixture.checkout);
      assert.ok(main);
      assert.equal(main.dirty, true);
      assert.equal(main.head, fixture.secondSha);
      assert.equal(main.isWorktree, false);

      const byUrl = await client.discoverWorkspace(
        { query: fixture.origin, roots: [fixture.root] },
        session.sessionId,
      );
      assert.equal(byUrl.checkouts.some((item) => item.path === fixture.checkout), true);

      const inspected = await client.inspectWorkspace({ path: fixture.checkout }, session.sessionId);
      assert.equal(inspected.dirty, true);
      assert.equal(inspected.head, fixture.secondSha);
      assert.equal(inspected.status.some((line) => line.includes("dirty.txt")), true);

      const ensured = await client.ensureWorkspace(
        { path: fixture.checkout, ref: fixture.firstSha, fetch: true },
        session.sessionId,
      );
      assert.equal(ensured.created, true);
      assert.equal(ensured.reused, false);
      assert.equal(ensured.head, fixture.firstSha);
      assert.equal(ensured.dirtyMain, true);
      assert.equal(await git(fixture.checkout, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
      assert.equal(await git(fixture.checkout, ["rev-parse", "HEAD"]), fixture.secondSha);
      assert.match(await git(fixture.checkout, ["status", "--porcelain"]), /dirty\.txt/);
      assert.equal(await git(ensured.path, ["rev-parse", "HEAD"]), fixture.firstSha);

      const reused = await client.ensureWorkspace(
        { path: fixture.checkout, ref: fixture.firstSha },
        session.sessionId,
      );
      assert.equal(reused.reused, true);
      assert.equal(reused.path, ensured.path);

      const releaseDir = path.join(ensured.path, "target", "release");
      await mkdir(releaseDir, { recursive: true });
      await writeFile(path.join(releaseDir, "cowork.exe"), "first-build");
      const otherDir = path.join(fixture.checkout, "target", "release");
      await mkdir(otherDir, { recursive: true });
      await writeFile(path.join(otherDir, "cowork.exe"), "second-build");

      const matched = await client.artifactsWorkspace(
        { path: ensured.path, sha: fixture.firstSha },
        session.sessionId,
      );
      assert.equal(matched.matchesHead, true);
      assert.equal(
        matched.matching.some(
          (item) => item.path.endsWith(`${path.sep}cowork.exe`) && item.head === fixture.firstSha,
        ),
        true,
      );
      assert.equal(
        matched.artifacts.some(
          (item) =>
            item.path.includes(fixture.checkout) &&
            item.head === fixture.secondSha &&
            item.matchesHead === false,
        ),
        true,
      );

      const mismatched = await client.artifactsWorkspace(
        { path: fixture.checkout, sha: fixture.firstSha },
        session.sessionId,
      );
      assert.equal(mismatched.matchesHead, false);
      assert.equal(
        mismatched.matching.some((item) => item.path.includes(fixture.checkout)),
        false,
      );

      const job = await client.startJob(
        {
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 4000)"],
          cwd: ensured.path,
          shell: false,
          pty: false,
        },
        session.sessionId,
      );
      const occupancy = await client.occupancyWorkspace({ path: ensured.path }, session.sessionId);
      assert.equal(occupancy.jobs.some((item) => item.jobId === job.jobId), true);
      assert.equal(occupancy.compileBusy, true);
      await client.stopJob(job.jobId, session.sessionId);

      const prepared = await client.prepareWorkspace(
        { query: "demo-app", ref: fixture.firstSha, roots: [fixture.root] },
        session.sessionId,
      );
      assert.equal(prepared.compilePath, ensured.path);
      assert.equal(prepared.reused, true);
      assert.equal(prepared.inspect.head, fixture.firstSha);

      await client.endControlSession(session.sessionId);
    } finally {
      await agent.close();
      await git(fixture.checkout, ["worktree", "prune"]).catch(() => undefined);
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});
