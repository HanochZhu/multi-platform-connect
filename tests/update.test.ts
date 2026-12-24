import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  compareVersions,
  maybeAutoUpdate,
  parseGitHubRemote,
} from "../src/update.js";

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(stderr || `${command} ${args.join(" ")} failed`));
    });
  });
}

async function git(cwd: string, args: string[]): Promise<void> {
  await run("git", ["-c", "user.name=mpc-test", "-c", "user.email=mpc-test@example.com", ...args], cwd);
}

async function writePackage(dir: string, version: string): Promise<void> {
  await writeFile(
    path.join(dir, "package.json"),
    `${JSON.stringify({ name: "multi-platform-connect", version }, null, 2)}\n`,
  );
}

async function createClonePair(localVersion: string, remoteVersion: string): Promise<{
  local: string;
  remote: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mpc-update-"));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const local = path.join(root, "local");
  await mkdir(remote);
  await mkdir(seed);
  await git(remote, ["init", "--bare"]);
  await git(seed, ["init", "-b", "main"]);
  await writePackage(seed, localVersion);
  await git(seed, ["add", "package.json"]);
  await git(seed, ["commit", "-m", "seed"]);
  await git(seed, ["remote", "add", "origin", remote]);
  await git(seed, ["push", "-u", "origin", "main"]);
  await git(root, ["clone", remote, local]);
  if (remoteVersion !== localVersion) {
    await writePackage(seed, remoteVersion);
    await git(seed, ["add", "package.json"]);
    await git(seed, ["commit", "-m", "bump"]);
    await git(seed, ["push", "origin", "main"]);
  }
  return { local, remote };
}

describe("auto update", () => {
  it("compares dotted versions", () => {
    assert.equal(compareVersions("0.4.0", "0.5.0"), -1);
    assert.equal(compareVersions("0.5.0", "0.4.9"), 1);
    assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
    assert.equal(compareVersions("v0.4.1", "0.4.0"), 1);
  });

  it("parses GitHub remotes", () => {
    assert.deepEqual(parseGitHubRemote("git@github.com:HanochZhu/multi-platform-connect.git"), {
      owner: "HanochZhu",
      repo: "multi-platform-connect",
    });
    assert.deepEqual(parseGitHubRemote("https://github.com/HanochZhu/multi-platform-connect.git"), {
      owner: "HanochZhu",
      repo: "multi-platform-connect",
    });
    assert.equal(parseGitHubRemote("/tmp/local.git"), null);
  });

  it("skips auto-update when disabled", async () => {
    const result = await maybeAutoUpdate({
      env: { MPC_NO_AUTO_UPDATE: "1" },
      log: () => undefined,
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "disabled");
  });

  it("skips a dirty clone", async () => {
    const { local } = await createClonePair("0.4.0", "0.5.0");
    await writeFile(path.join(local, "notes.txt"), "local edit\n");
    const result = await maybeAutoUpdate({
      repoRoot: local,
      env: {},
      log: () => undefined,
      runInstall: false,
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.reason, "dirty");
    const localPackage = JSON.parse(await readFile(path.join(local, "package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(localPackage.version, "0.4.0");
  });

  it("stays put when the remote version is not newer", async () => {
    const { local } = await createClonePair("0.4.0", "0.4.0");
    const result = await maybeAutoUpdate({
      repoRoot: local,
      env: {},
      log: () => undefined,
      runInstall: false,
    });
    assert.equal(result.status, "up-to-date");
    assert.equal(result.updated, false);
    assert.equal(result.localVersion, "0.4.0");
  });

  it("pulls the latest remote code when GitHub has a newer version", async () => {
    const { local } = await createClonePair("0.4.0", "0.5.0");
    const result = await maybeAutoUpdate({
      repoRoot: local,
      env: {},
      log: () => undefined,
      runInstall: false,
      fetchImpl: async () =>
        new Response(JSON.stringify({ version: "0.5.0" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    assert.equal(result.status, "updated");
    assert.equal(result.updated, true);
    assert.equal(result.localVersion, "0.4.0");
    assert.equal(result.remoteVersion, "0.5.0");
    const localPackage = JSON.parse(await readFile(path.join(local, "package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(localPackage.version, "0.5.0");
  });
});
