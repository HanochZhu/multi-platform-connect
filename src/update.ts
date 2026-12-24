import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_UPDATE_INTERVAL_MS = 30 * 60_000;
const GIT_TIMEOUT_MS = 20_000;
const FETCH_TIMEOUT_MS = 8_000;
const NPM_TIMEOUT_MS = 180_000;

export type AutoUpdateStatus =
  | "updated"
  | "up-to-date"
  | "skipped"
  | "failed";

export interface AutoUpdateResult {
  status: AutoUpdateStatus;
  updated: boolean;
  localVersion?: string;
  remoteVersion?: string;
  reason?: string;
}

export interface AutoUpdateOptions {
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  runInstall?: boolean;
  manual?: boolean;
}

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface GitHubRepo {
  owner: string;
  repo: string;
}

const require = createRequire(import.meta.url);

export function defaultRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, "")
      .split(".")
      .map((part) => {
        const match = part.match(/^\d+/);
        return match ? Number(match[0]) : 0;
      });
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length, 3);
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) {
      return delta > 0 ? 1 : -1;
    }
  }
  return 0;
}

export function parseGitHubRemote(remoteUrl: string): GitHubRepo | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "");
  const ssh = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+)$/i);
  if (ssh) {
    return { owner: ssh[1], repo: ssh[2] };
  }
  const https = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)$/i);
  if (https) {
    return { owner: https[1], repo: https[2] };
  }
  const sshUrl = trimmed.match(/^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+)$/i);
  if (sshUrl) {
    return { owner: sshUrl[1], repo: sshUrl[2] };
  }
  return null;
}

export function autoUpdateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MPC_NO_AUTO_UPDATE === "1" || env.MPC_UPDATED === "1";
}

function logLine(options: AutoUpdateOptions, message: string): void {
  (options.log ?? ((text) => console.error(text)))(message);
}

function npmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} ${args.join(" ")} timed out`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function git(
  repoRoot: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<CommandResult> {
  return runCommand("git", args, repoRoot, timeoutMs);
}

async function gitOk(repoRoot: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  const result = await git(repoRoot, args, timeoutMs);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed`);
  }
  return result.stdout.trim();
}

async function readJsonVersion(filePath: string): Promise<string> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as { version?: unknown };
  if (typeof parsed.version !== "string" || !parsed.version.trim()) {
    throw new Error(`Missing version in ${filePath}`);
  }
  return parsed.version.trim();
}

async function fileDigest(filePath: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(filePath)).digest("hex");
  } catch {
    return null;
  }
}

async function isGitRepo(repoRoot: string): Promise<boolean> {
  try {
    const inside = await gitOk(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
    return inside === "true";
  } catch {
    return false;
  }
}

async function isDirty(repoRoot: string): Promise<boolean> {
  const status = await gitOk(repoRoot, ["status", "--porcelain"]);
  return status.length > 0;
}

async function currentBranch(repoRoot: string): Promise<string> {
  const branch = await gitOk(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch && branch !== "HEAD") {
    return branch;
  }
  try {
    const remoteHead = await gitOk(repoRoot, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
    return remoteHead.replace(/^origin\//, "") || "main";
  } catch {
    return "main";
  }
}

async function originUrl(repoRoot: string): Promise<string | null> {
  try {
    return await gitOk(repoRoot, ["remote", "get-url", "origin"]);
  } catch {
    return null;
  }
}

async function fetchGitHubVersion(
  repo: GitHubRepo,
  branch: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const url = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${encodeURIComponent(branch)}/package.json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOriginVersion(repoRoot: string, branch: string): Promise<string | null> {
  const fetched = await git(repoRoot, ["fetch", "origin", branch]);
  if (fetched.code !== 0) {
    return null;
  }
  try {
    const raw = await gitOk(repoRoot, ["show", `origin/${branch}:package.json`]);
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

async function canFastForward(repoRoot: string, branch: string): Promise<boolean> {
  const result = await git(repoRoot, ["merge-base", "--is-ancestor", "HEAD", `origin/${branch}`]);
  return result.code === 0;
}

async function installDependencies(repoRoot: string, env: NodeJS.ProcessEnv): Promise<void> {
  const result = await runCommand(npmCommand(), ["install"], repoRoot, NPM_TIMEOUT_MS, env);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || "npm install failed");
  }
}

export async function maybeAutoUpdate(options: AutoUpdateOptions = {}): Promise<AutoUpdateResult> {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!options.manual && env.MPC_NO_AUTO_UPDATE === "1") {
    return { status: "skipped", updated: false, reason: "disabled" };
  }
  if (!options.manual && env.MPC_UPDATED === "1") {
    return { status: "skipped", updated: false, reason: "already-updated" };
  }
  if (!(await isGitRepo(repoRoot))) {
    return { status: "skipped", updated: false, reason: "not-a-git-clone" };
  }
  if (await isDirty(repoRoot)) {
    logLine(options, "mpc auto-update skipped: local files have uncommitted changes");
    return { status: "skipped", updated: false, reason: "dirty" };
  }

  let localVersion: string;
  try {
    localVersion = await readJsonVersion(path.join(repoRoot, "package.json"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logLine(options, `mpc auto-update skipped: ${reason}`);
    return { status: "failed", updated: false, reason };
  }

  const branch = await currentBranch(repoRoot);
  const remote = await originUrl(repoRoot);
  if (!remote) {
    return { status: "skipped", updated: false, localVersion, reason: "missing-origin" };
  }

  const github = parseGitHubRemote(remote);
  let remoteVersion = github ? await fetchGitHubVersion(github, branch, fetchImpl) : null;
  if (!remoteVersion) {
    remoteVersion = await fetchOriginVersion(repoRoot, branch);
  }
  if (!remoteVersion) {
    logLine(options, "mpc auto-update skipped: could not read the remote version");
    return { status: "failed", updated: false, localVersion, reason: "remote-version-unavailable" };
  }

  if (compareVersions(remoteVersion, localVersion) <= 0) {
    return {
      status: "up-to-date",
      updated: false,
      localVersion,
      remoteVersion,
      reason: "up-to-date",
    };
  }

  logLine(
    options,
    `mpc found GitHub version ${remoteVersion} (local ${localVersion}); pulling the latest code`,
  );

  const fetched = await git(repoRoot, ["fetch", "origin", branch]);
  if (fetched.code !== 0) {
    const reason = fetched.stderr.trim() || "git fetch failed";
    logLine(options, `mpc auto-update failed: ${reason}`);
    return { status: "failed", updated: false, localVersion, remoteVersion, reason };
  }
  if (!(await canFastForward(repoRoot, branch))) {
    logLine(options, "mpc auto-update skipped: local branch cannot fast-forward to origin");
    return { status: "skipped", updated: false, localVersion, remoteVersion, reason: "diverged" };
  }

  const packageBefore = await fileDigest(path.join(repoRoot, "package.json"));
  const lockBefore = await fileDigest(path.join(repoRoot, "package-lock.json"));
  const pulled = await git(repoRoot, ["pull", "--ff-only", "origin", branch]);
  if (pulled.code !== 0) {
    const reason = pulled.stderr.trim() || "git pull failed";
    logLine(options, `mpc auto-update failed: ${reason}`);
    return { status: "failed", updated: false, localVersion, remoteVersion, reason };
  }

  const packageAfter = await fileDigest(path.join(repoRoot, "package.json"));
  const lockAfter = await fileDigest(path.join(repoRoot, "package-lock.json"));
  const depsChanged = packageBefore !== packageAfter || lockBefore !== lockAfter;
  if (options.runInstall !== false && depsChanged) {
    try {
      await installDependencies(repoRoot, env);
    } catch (error) {
      await git(repoRoot, ["reset", "--hard", "ORIG_HEAD"]);
      const reason = error instanceof Error ? error.message : String(error);
      logLine(options, `mpc auto-update failed: ${reason}`);
      return { status: "failed", updated: false, localVersion, remoteVersion, reason };
    }
  }

  const nextVersion = await readJsonVersion(path.join(repoRoot, "package.json"));
  logLine(options, `mpc updated from ${localVersion} to ${nextVersion}`);
  return {
    status: "updated",
    updated: true,
    localVersion,
    remoteVersion: nextVersion,
  };
}

export async function restartCurrentProcess(repoRoot = defaultRepoRoot()): Promise<never> {
  const tsxCli = require.resolve("tsx/cli");
  const cli = path.join(repoRoot, "src", "cli.ts");
  const child = spawn(process.execPath, [tsxCli, cli, ...process.argv.slice(2)], {
    cwd: process.cwd(),
    stdio: "inherit",
    env: { ...process.env, MPC_UPDATED: "1" },
  });
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const forward = (signal: NodeJS.Signals) => {
    child.kill(signal);
  };
  for (const signal of signals) {
    process.on(signal, forward);
  }
  const code = await new Promise<number>((resolve) => {
    child.on("exit", (exitCode, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(exitCode ?? 1);
    });
  });
  process.exit(code);
}

export function startAutoUpdateWatch(
  onUpdated: () => Promise<void>,
  options: AutoUpdateOptions = {},
): () => void {
  const env = options.env ?? process.env;
  if (env.MPC_NO_AUTO_UPDATE === "1") {
    return () => undefined;
  }
  const intervalMs = Number(env.MPC_UPDATE_INTERVAL_MS ?? DEFAULT_UPDATE_INTERVAL_MS);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return () => undefined;
  }
  let running = false;
  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void maybeAutoUpdate({ ...options, env: { ...env, MPC_UPDATED: undefined } })
      .then(async (result) => {
        if (result.updated) {
          await onUpdated();
        }
      })
      .catch((error: unknown) => {
        logLine(options, `mpc auto-update failed: ${error instanceof Error ? error.message : error}`);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
