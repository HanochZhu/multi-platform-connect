import { execFile } from "node:child_process";
import { access, mkdir, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { listProcesses } from "./processes.js";
import {
  DEFAULT_WORKSPACE_DISCOVER_DEPTH,
  DEFAULT_WORKSPACE_DISCOVER_LIMIT,
  MAX_WORKSPACE_ARTIFACT_WALK,
  MAX_WORKSPACE_ARTIFACTS,
  MAX_WORKSPACE_DISCOVER_DEPTH,
  MAX_WORKSPACE_DISCOVER_DIRS,
  MAX_WORKSPACE_DISCOVER_LIMIT,
  type JobRecord,
  type WorkspaceArtifact,
  type WorkspaceArtifactsRequest,
  type WorkspaceArtifactsResult,
  type WorkspaceCacheEntry,
  type WorkspaceCheckout,
  type WorkspaceDiscoverRequest,
  type WorkspaceDiscoverResult,
  type WorkspaceEnsureRequest,
  type WorkspaceEnsureResult,
  type WorkspaceInspectRequest,
  type WorkspaceInspectResult,
  type WorkspaceOccupancyRequest,
  type WorkspaceOccupancyResult,
  type WorkspaceOccupiedProcess,
  type WorkspacePrepareRequest,
  type WorkspacePrepareResult,
  type WorkspaceRemote,
  type WorkspaceSubmodule,
  type WorkspaceWorktree,
} from "./protocol.js";

const execFileAsync = promisify(execFile);

const SKIP_DIR_NAMES = new Set(
  [
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    "coverage",
    "vendor",
    ".cache",
    ".npm",
    ".cargo",
    ".Trash",
    "Library",
    "AppData",
    "Windows",
    "Program Files",
    "Program Files (x86)",
    "ProgramData",
    "$Recycle.Bin",
    "System Volume Information",
  ].map((name) => name.toLowerCase()),
);

const ARTIFACT_DIR_NAMES = new Set(
  ["target", "dist", "release", "out", "build", "artifacts", "packages"].map((name) =>
    name.toLowerCase(),
  ),
);

const COMPILE_PROCESS_RE =
  /\b(cargo|rustc|npm|yarn|pnpm|node|cmake|ninja|msbuild|electron-builder|webpack|vite|tsc)\b/i;
const TEST_PROCESS_RE = /\b(wdio|playwright|jest|mocha|vitest|pytest|ctest)\b/i;
const COWORK_PROCESS_RE = /cowork/i;
const INSTALLER_RE = /\.(dmg|msi|pkg|appimage|deb|rpm|exe|zip)$/i;
const NODE_LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"];

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface CheckoutProbe {
  path: string;
  gitDir: string;
  commonDir: string;
  mainPath: string;
  isWorktree: boolean;
  isSubmodule: boolean;
}

interface EnsureSnapshot {
  ref: string;
  head: string;
  fetched: boolean;
  dirtyMain: boolean;
  mainBranch: string | null;
  mainHead: string | null;
  mainPath: string;
}

function clampInt(value: number | undefined, fallback: number, max: number): number {
  if (!value || Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(value)), max);
}

function resolveAgainst(targetPath: string, cwd?: string): string {
  return path.resolve(cwd?.trim() || process.cwd(), targetPath);
}

function pathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function looksLikeSha(value: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(value.trim());
}

function looksLikePath(value: string): boolean {
  return path.isAbsolute(value) || value.includes("/") || value.includes("\\");
}

export function headsMatch(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = left?.trim().toLowerCase() ?? "";
  const b = right?.trim().toLowerCase() ?? "";
  if (a.length < 7 || b.length < 7) {
    return false;
  }
  return a.startsWith(b) || b.startsWith(a);
}

export function normalizeRepoUrl(url: string): string {
  let value = url.trim().replace(/\\/g, "/");
  value = value.replace(/\.git$/i, "");
  value = value.replace(/^git@([^:]+):/i, "$1/");
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  value = value.replace(/^[^@]+@/, "");
  return value.replace(/\/+$/, "").toLowerCase();
}

function repoNameFromUrl(url: string): string {
  const normalized = normalizeRepoUrl(url);
  return normalized.split("/").filter(Boolean).pop() ?? normalized;
}

function requireText(value: string | undefined, message: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(message);
  }
  return trimmed;
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function canonicalPath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function git(cwd: string, args: string[], timeoutMs = 30_000): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode: 0 };
  } catch (error) {
    const err = error as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: number | string;
      killed?: boolean;
      message?: string;
    };
    if (err.code === "ENOENT") {
      throw new Error("git is not available on this device");
    }
    if (err.killed) {
      throw new Error(`git ${args.join(" ")} timed out`);
    }
    return {
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? err.message ?? "",
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

async function gitOk(cwd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  const result = await git(cwd, args, timeoutMs);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed`);
  }
  return result.stdout.trim();
}

async function probeCheckout(targetPath: string): Promise<CheckoutProbe | undefined> {
  const resolved = await canonicalPath(targetPath);
  const gitPath = path.join(resolved, ".git");
  if (!(await pathExists(gitPath))) {
    const top = await git(resolved, ["rev-parse", "--show-toplevel"]);
    if (top.exitCode !== 0) {
      return undefined;
    }
    return probeCheckout(top.stdout.trim());
  }

  const gitDir = await gitOk(resolved, ["rev-parse", "--absolute-git-dir"]).catch(async () =>
    path.resolve(resolved, await gitOk(resolved, ["rev-parse", "--git-dir"])),
  );
  const commonRaw = await gitOk(resolved, ["rev-parse", "--git-common-dir"]);
  const commonDir = path.resolve(resolved, commonRaw);
  const gitStat = await stat(gitPath);
  const isLinked = gitStat.isFile();
  const gitDirPosix = gitDir.replace(/\\/g, "/");
  const isSubmodule = isLinked && /\/\.git\/modules\//.test(gitDirPosix);
  const isWorktree = isLinked && /\/\.git\/worktrees\//.test(gitDirPosix);
  const mainPath = await canonicalPath(
    path.basename(commonDir).toLowerCase() === ".git" ? path.dirname(commonDir) : resolved,
  );

  return {
    path: resolved,
    gitDir,
    commonDir,
    mainPath,
    isWorktree,
    isSubmodule,
  };
}

async function requireCheckout(targetPath: string, cwd?: string): Promise<CheckoutProbe> {
  const resolved = resolveAgainst(targetPath, cwd);
  const probe = await probeCheckout(resolved);
  if (!probe) {
    throw new Error(`path is not a git checkout: ${resolved}`);
  }
  if (probe.isSubmodule) {
    throw new Error(`path is a submodule, not a workspace checkout: ${probe.path}`);
  }
  return probe;
}

async function readRemotes(repoPath: string): Promise<WorkspaceRemote[]> {
  const output = await git(repoPath, ["remote", "-v"]);
  if (output.exitCode !== 0) {
    return [];
  }
  const remotes = new Map<string, string>();
  for (const line of output.stdout.split("\n")) {
    const match = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (match?.[1] && match[2] && !remotes.has(match[1])) {
      remotes.set(match[1], match[2]);
    }
  }
  return [...remotes.entries()].map(([name, url]) => ({ name, url }));
}

async function readHead(repoPath: string): Promise<string | null> {
  const result = await git(repoPath, ["rev-parse", "HEAD"]);
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

async function readBranch(repoPath: string): Promise<string | null> {
  const result = await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (result.exitCode !== 0) {
    return null;
  }
  const branch = result.stdout.trim();
  return !branch || branch === "HEAD" ? null : branch;
}

async function readStatus(repoPath: string): Promise<string[]> {
  const result = await git(repoPath, ["status", "--porcelain=v1"]);
  return result.exitCode === 0 ? nonEmptyLines(result.stdout) : [];
}

async function isDirty(repoPath: string): Promise<boolean> {
  return (await readStatus(repoPath)).length > 0;
}

function parseWorktreeList(stdout: string): Array<Partial<WorkspaceWorktree> & { path: string }> {
  const records: Array<Partial<WorkspaceWorktree> & { path: string }> = [];
  let current: (Partial<WorkspaceWorktree> & { path?: string }) | undefined;

  function flush(): void {
    if (current?.path) {
      records.push({ ...current, path: current.path });
    }
    current = undefined;
  }

  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length) };
      continue;
    }
    if (!current) {
      continue;
    }
    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line.startsWith("locked")) {
      current.locked = true;
    } else if (line.startsWith("prunable")) {
      current.prunable = true;
    }
  }
  flush();
  return records;
}

async function readWorktrees(repoPath: string): Promise<WorkspaceWorktree[]> {
  const result = await git(repoPath, ["worktree", "list", "--porcelain"]);
  if (result.exitCode !== 0) {
    return [];
  }
  const worktrees: WorkspaceWorktree[] = [];
  for (const item of parseWorktreeList(result.stdout)) {
    worktrees.push({
      path: await canonicalPath(item.path),
      head: item.head ?? null,
      branch: item.branch ?? null,
      detached: item.detached === true,
      bare: item.bare === true,
      locked: item.locked === true,
      prunable: item.prunable === true,
    });
  }
  return worktrees;
}

function submoduleStatus(prefix: string | undefined, detail: string | undefined): string {
  const status = `${prefix ?? " "}${detail ? ` ${detail}` : ""}`.trim();
  return status || "ok";
}

async function readSubmodules(repoPath: string): Promise<WorkspaceSubmodule[]> {
  const result = await git(repoPath, ["submodule", "status", "--recursive"]);
  if (result.exitCode !== 0 || !result.stdout.trim()) {
    return [];
  }
  return nonEmptyLines(result.stdout).flatMap((line) => {
    const match = line.match(/^([ +\-U])?([0-9a-f]{7,40})\s+(\S+)(?:\s+\((.*)\))?$/i);
    if (!match?.[2] || !match[3]) {
      return [];
    }
    return [
      {
        path: match[3],
        sha: match[2],
        status: submoduleStatus(match[1], match[4]),
      },
    ];
  });
}

async function describeCheckout(targetPath: string): Promise<WorkspaceCheckout> {
  const probe = await requireCheckout(targetPath);
  const [branch, head, status, remotes, worktrees] = await Promise.all([
    readBranch(probe.path),
    readHead(probe.path),
    readStatus(probe.path),
    readRemotes(probe.path),
    readWorktrees(probe.path),
  ]);
  return {
    path: probe.path,
    name: path.basename(probe.mainPath),
    mainPath: probe.mainPath,
    isWorktree: probe.isWorktree,
    branch,
    head,
    dirty: status.length > 0,
    remotes,
    worktrees,
  };
}

function defaultSearchRoots(cwd: string): string[] {
  const home = os.homedir();
  const named = ["code", "src", "repos", "projects", "work", "dev", "git", "AI", "workspace"];
  const roots = [cwd, ...named.map((name) => path.join(home, name))];
  if (process.platform === "win32") {
    for (const drive of ["C:\\", "D:\\", "E:\\"]) {
      roots.push(drive, path.join(drive, "AI"), path.join(drive, "code"), path.join(drive, "src"));
    }
  }
  const extra = process.env.MPC_WORKSPACE_ROOTS?.split(path.delimiter) ?? [];
  roots.push(...extra);
  return roots;
}

async function existingDirs(candidates: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = pathKey(resolved);
    if (seen.has(key)) {
      continue;
    }
    try {
      const stats = await stat(resolved);
      if (!stats.isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    seen.add(key);
    roots.push(resolved);
  }
  return roots;
}

function shouldSkipDir(name: string): boolean {
  return SKIP_DIR_NAMES.has(name.toLowerCase());
}

async function findCheckoutPaths(
  roots: string[],
  maxDepth: number,
): Promise<{ paths: string[]; scannedDirs: number; truncated: boolean }> {
  const found: string[] = [];
  const seen = new Set<string>();
  let scannedDirs = 0;
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = roots.map((dir) => ({ dir, depth: 0 }));

  while (queue.length > 0) {
    if (scannedDirs >= MAX_WORKSPACE_DISCOVER_DIRS) {
      truncated = true;
      break;
    }
    const current = queue.shift();
    if (!current) {
      break;
    }
    scannedDirs += 1;
    const key = pathKey(current.dir);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    if (await pathExists(path.join(current.dir, ".git"))) {
      const probe = await probeCheckout(current.dir);
      if (probe && !probe.isSubmodule) {
        found.push(probe.path);
        for (const worktree of await readWorktrees(probe.path)) {
          if (await pathExists(worktree.path)) {
            found.push(path.resolve(worktree.path));
          }
        }
      }
      continue;
    }

    if (current.depth >= maxDepth) {
      continue;
    }
    const names = await readdir(current.dir).catch(() => []);
    for (const name of names) {
      if (name === "." || name === ".." || shouldSkipDir(name)) {
        continue;
      }
      const child = path.join(current.dir, name);
      try {
        const stats = await stat(child);
        if (stats.isDirectory()) {
          queue.push({ dir: child, depth: current.depth + 1 });
        }
      } catch {
        // Skip unreadable entries.
      }
    }
  }

  return { paths: [...new Set(found.map((item) => path.resolve(item)))], scannedDirs, truncated };
}

function checkoutMatches(checkout: WorkspaceCheckout, query: string | undefined): boolean {
  const needle = query?.trim();
  if (!needle) {
    return true;
  }
  if (looksLikePath(needle)) {
    const resolved = path.resolve(needle);
    if (samePath(checkout.path, resolved) || isInside(resolved, checkout.path) || isInside(checkout.path, resolved)) {
      return true;
    }
  }
  const lowered = needle.toLowerCase();
  if (looksLikeSha(needle) && headsMatch(checkout.head, needle)) {
    return true;
  }
  if (checkout.name.toLowerCase().includes(lowered) || path.basename(checkout.path).toLowerCase().includes(lowered)) {
    return true;
  }
  if (checkout.path.toLowerCase().includes(lowered)) {
    return true;
  }
  const normalizedQuery = normalizeRepoUrl(needle);
  return checkout.remotes.some((remote) => {
    const normalized = normalizeRepoUrl(remote.url);
    return (
      normalized === normalizedQuery ||
      normalized.includes(normalizedQuery) ||
      normalizedQuery.includes(normalized) ||
      repoNameFromUrl(remote.url) === lowered ||
      repoNameFromUrl(remote.url) === repoNameFromUrl(needle)
    );
  });
}

async function cacheEntry(
  kind: WorkspaceCacheEntry["kind"],
  targetPath: string,
  reusableIfPresent: boolean,
  missingReason: string,
  presentReason: string,
): Promise<WorkspaceCacheEntry> {
  try {
    const stats = await stat(targetPath);
    return {
      kind,
      path: targetPath,
      exists: true,
      mtime: stats.mtime.toISOString(),
      reusable: reusableIfPresent,
      reason: presentReason,
    };
  } catch {
    return {
      kind,
      path: targetPath,
      exists: false,
      mtime: null,
      reusable: false,
      reason: missingReason,
    };
  }
}

async function lockfileNewer(lockPath: string, cachePath: string): Promise<boolean> {
  try {
    const [lock, cache] = await Promise.all([stat(lockPath), stat(cachePath)]);
    return lock.mtimeMs > cache.mtimeMs;
  } catch {
    return false;
  }
}

async function cacheIsFresh(cachePath: string, lockPaths: string[]): Promise<boolean> {
  if (!(await pathExists(cachePath))) {
    return false;
  }
  for (const lockPath of lockPaths) {
    if (await lockfileNewer(lockPath, cachePath)) {
      return false;
    }
  }
  return true;
}

function electronCachePath(home: string): string {
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Caches", "electron");
  }
  if (process.platform === "win32") {
    return path.join(home, "AppData", "Local", "electron", "Cache");
  }
  return path.join(home, ".cache", "electron");
}

async function collectCaches(repoPath: string): Promise<WorkspaceCacheEntry[]> {
  const home = os.homedir();
  const nodeModules = path.join(repoPath, "node_modules");
  const cargoTarget = path.join(repoPath, "target");
  const npmCache =
    process.platform === "win32"
      ? path.join(home, "AppData", "Local", "npm-cache")
      : path.join(home, ".npm");
  const cargoCache = path.join(home, ".cargo", "registry");
  const electronCaches = [path.join(repoPath, "node_modules", "electron"), electronCachePath(home)];

  const nodeReusable = await cacheIsFresh(
    nodeModules,
    NODE_LOCKFILES.map((name) => path.join(repoPath, name)),
  );
  const cargoReusable = await cacheIsFresh(cargoTarget, [path.join(repoPath, "Cargo.lock")]);

  return Promise.all([
    cacheEntry(
      "node_modules",
      nodeModules,
      nodeReusable,
      "node_modules is missing",
      nodeReusable ? "node_modules is present and lockfiles are not newer" : "node_modules is older than a lockfile",
    ),
    cacheEntry(
      "cargo_target",
      cargoTarget,
      cargoReusable,
      "cargo target is missing",
      cargoReusable ? "cargo target is present and Cargo.lock is not newer" : "cargo target is older than Cargo.lock",
    ),
    cacheEntry("npm", npmCache, true, "npm cache is missing", "npm cache is present"),
    cacheEntry("cargo", cargoCache, true, "cargo registry cache is missing", "cargo registry cache is present"),
    ...electronCaches.map((cachePath) =>
      cacheEntry("electron", cachePath, true, "electron cache is missing", "electron cache is present"),
    ),
  ]);
}

function artifactKind(name: string, isDirectory: boolean): WorkspaceArtifact["kind"] {
  if (isDirectory) {
    return "release_dir";
  }
  if (/^cowork(\.exe)?$/i.test(name) || name.toLowerCase().endsWith(".app")) {
    return "binary";
  }
  if (INSTALLER_RE.test(name)) {
    return "installer";
  }
  return "other";
}

function looksLikeArtifact(name: string, isDirectory: boolean): boolean {
  if (isDirectory) {
    return ARTIFACT_DIR_NAMES.has(name.toLowerCase()) || name.toLowerCase().endsWith(".app");
  }
  return /^cowork(\.exe)?$/i.test(name) || INSTALLER_RE.test(name);
}

async function nearestHead(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath);
  try {
    const stats = await stat(current);
    if (stats.isFile()) {
      current = path.dirname(current);
    }
  } catch {
    return null;
  }
  while (true) {
    if (await pathExists(path.join(current, ".git"))) {
      return readHead(current);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function addArtifact(
  artifacts: WorkspaceArtifact[],
  seen: Set<string>,
  targetPath: string,
  stats: { size: number; mtime: Date },
  kind: WorkspaceArtifact["kind"],
  targetSha?: string,
): Promise<void> {
  const key = pathKey(targetPath);
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  const head = await nearestHead(targetPath);
  artifacts.push({
    path: targetPath,
    name: path.basename(targetPath),
    kind,
    size: kind === "release_dir" ? 0 : stats.size,
    mtime: stats.mtime.toISOString(),
    head,
    matchesHead: targetSha ? headsMatch(head, targetSha) : false,
  });
}

async function collectArtifacts(roots: string[], targetSha?: string): Promise<WorkspaceArtifact[]> {
  const artifacts: WorkspaceArtifact[] = [];
  const seen = new Set<string>();
  let scanned = 0;

  for (const root of roots) {
    const stack = [root];
    while (stack.length > 0 && scanned < MAX_WORKSPACE_ARTIFACT_WALK && artifacts.length < MAX_WORKSPACE_ARTIFACTS) {
      const current = stack.pop();
      if (!current) {
        break;
      }
      let stats;
      try {
        stats = await stat(current);
      } catch {
        continue;
      }
      scanned += 1;
      const name = path.basename(current);
      if (stats.isDirectory()) {
        if (looksLikeArtifact(name, true) && !samePath(current, root)) {
          await addArtifact(artifacts, seen, current, stats, "release_dir", targetSha);
        }
        if (name === ".git" || name === "node_modules") {
          continue;
        }
        const names = await readdir(current).catch(() => []);
        for (const child of names) {
          if (child === "." || child === ".." || child === "node_modules" || child === ".git") {
            continue;
          }
          stack.push(path.join(current, child));
        }
        continue;
      }
      if (!stats.isFile() || !looksLikeArtifact(name, false)) {
        continue;
      }
      await addArtifact(artifacts, seen, current, stats, artifactKind(name, false), targetSha);
    }
  }

  artifacts.sort((a, b) => b.mtime.localeCompare(a.mtime));
  return artifacts;
}

async function relatedSearchRoots(probe: CheckoutProbe): Promise<string[]> {
  const roots = new Set<string>([probe.path, probe.mainPath]);
  for (const worktree of await readWorktrees(probe.path)) {
    roots.add(path.resolve(worktree.path));
  }
  return [...roots];
}

async function resolveCommit(repoPath: string, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new Error("ref is required");
  }
  const candidates = looksLikeSha(trimmed)
    ? [trimmed]
    : [`origin/${trimmed}`, trimmed, `refs/heads/${trimmed}`, `refs/remotes/origin/${trimmed}`];
  for (const candidate of candidates) {
    const result = await git(repoPath, ["rev-parse", "--verify", `${candidate}^{commit}`]);
    if (result.exitCode === 0 && result.stdout.trim()) {
      return result.stdout.trim();
    }
  }
  throw new Error(`cannot resolve ref "${trimmed}" in ${repoPath}`);
}

async function fetchRepo(repoPath: string, ref: string): Promise<boolean> {
  const remotes = await readRemotes(repoPath);
  if (remotes.length === 0) {
    return false;
  }
  const fetched = await git(repoPath, ["fetch", "--all", "--tags", "--prune"], 120_000);
  if (looksLikeSha(ref)) {
    await git(repoPath, ["fetch", "origin", ref], 120_000);
  }
  if (fetched.exitCode !== 0) {
    throw new Error(fetched.stderr.trim() || "git fetch failed");
  }
  return true;
}

async function isCleanMatchingHead(
  targetPath: string,
  sha: string,
  knownHead?: string | null,
): Promise<boolean> {
  const head = knownHead ?? (await readHead(targetPath));
  return headsMatch(head, sha) && !(await isDirty(targetPath));
}

async function isReusableCheckout(targetPath: string, sha: string): Promise<boolean> {
  return Boolean(await probeCheckout(targetPath)) && (await isCleanMatchingHead(targetPath, sha));
}

async function worktreeDestination(
  mainPath: string,
  sha: string,
  requested?: string,
  cwd?: string,
): Promise<string> {
  if (requested?.trim()) {
    return resolveAgainst(requested, cwd);
  }
  const repoName = path.basename(mainPath);
  const parent = path.join(path.dirname(mainPath), ".mpc-worktrees", repoName);
  const shortSha = sha.slice(0, 10);
  for (let index = 0; index < 20; index += 1) {
    const candidate = path.join(parent, index === 0 ? shortSha : `${shortSha}-${index + 1}`);
    if (!(await pathExists(candidate))) {
      return candidate;
    }
    if (await isReusableCheckout(candidate, sha)) {
      return candidate;
    }
  }
  throw new Error(`no free worktree path for ${shortSha} under ${parent}`);
}

async function initSubmodules(repoPath: string): Promise<boolean> {
  if (!(await pathExists(path.join(repoPath, ".gitmodules")))) {
    return false;
  }
  await gitOk(repoPath, ["submodule", "update", "--init", "--recursive"], 180_000);
  return true;
}

async function ensureResult(
  worktreePath: string,
  snapshot: EnsureSnapshot,
  reused: boolean,
  submodulesInitialized: boolean,
): Promise<WorkspaceEnsureResult> {
  return {
    path: await canonicalPath(worktreePath),
    mainPath: await canonicalPath(snapshot.mainPath),
    ref: snapshot.ref,
    head: snapshot.head,
    reused,
    created: !reused,
    fetched: snapshot.fetched,
    submodulesInitialized,
    dirtyMain: snapshot.dirtyMain,
    mainBranch: snapshot.mainBranch,
    mainHead: snapshot.mainHead,
  };
}

async function reuseEnsureResult(worktreePath: string, snapshot: EnsureSnapshot): Promise<WorkspaceEnsureResult> {
  await initSubmodules(worktreePath);
  return ensureResult(
    worktreePath,
    snapshot,
    true,
    await pathExists(path.join(worktreePath, ".gitmodules")),
  );
}

function processKind(name: string, command: string): WorkspaceOccupiedProcess["kind"] {
  const haystack = `${name} ${command}`;
  if (COWORK_PROCESS_RE.test(haystack)) {
    return "cowork";
  }
  if (TEST_PROCESS_RE.test(haystack)) {
    return "test";
  }
  if (COMPILE_PROCESS_RE.test(haystack)) {
    return "compile";
  }
  return "other";
}

function processTouchesPath(command: string, targetPath: string | undefined): boolean {
  if (!targetPath) {
    return true;
  }
  const haystack = command.replace(/\\/g, "/").toLowerCase();
  const needle = path.resolve(targetPath).replace(/\\/g, "/").toLowerCase();
  return haystack.includes(needle);
}

export async function discoverWorkspace(
  request: WorkspaceDiscoverRequest = {},
  cwd?: string,
): Promise<WorkspaceDiscoverResult> {
  const query = request.query?.trim() || undefined;
  const maxDepth = clampInt(request.maxDepth, DEFAULT_WORKSPACE_DISCOVER_DEPTH, MAX_WORKSPACE_DISCOVER_DEPTH);
  const limit = clampInt(request.limit, DEFAULT_WORKSPACE_DISCOVER_LIMIT, MAX_WORKSPACE_DISCOVER_LIMIT);
  const sessionCwd = cwd?.trim() || process.cwd();
  const requestedRoots = [
    ...(request.roots ?? []).map((root) => resolveAgainst(root, sessionCwd)),
    ...(query && looksLikePath(query) ? [resolveAgainst(query, sessionCwd)] : []),
    ...(request.roots?.length ? [] : defaultSearchRoots(sessionCwd)),
  ];
  const roots = await existingDirs(requestedRoots);
  const walked = await findCheckoutPaths(roots, maxDepth);
  const unique = new Map<string, WorkspaceCheckout>();
  for (const checkoutPath of walked.paths) {
    try {
      const checkout = await describeCheckout(checkoutPath);
      unique.set(pathKey(checkout.path), checkout);
    } catch {
      // Ignore checkouts that disappeared or cannot be inspected.
    }
  }
  const matched = [...unique.values()]
    .filter((checkout) => checkoutMatches(checkout, query))
    .sort((a, b) => Number(a.isWorktree) - Number(b.isWorktree) || a.path.localeCompare(b.path));
  const checkouts = matched.slice(0, limit);
  return {
    query: query ?? null,
    roots,
    truncated: walked.truncated || matched.length > checkouts.length,
    scannedDirs: walked.scannedDirs,
    checkouts,
  };
}

export async function inspectWorkspace(
  request: WorkspaceInspectRequest,
  cwd?: string,
): Promise<WorkspaceInspectResult> {
  requireText(request.path, "path is required");
  const probe = await requireCheckout(request.path, cwd);
  const [branch, head, status, remotes, worktrees, submodules, caches, artifacts] = await Promise.all([
    readBranch(probe.path),
    readHead(probe.path),
    readStatus(probe.path),
    readRemotes(probe.path),
    readWorktrees(probe.path),
    readSubmodules(probe.path),
    collectCaches(probe.path),
    collectArtifacts([probe.path]),
  ]);
  return {
    path: probe.path,
    mainPath: probe.mainPath,
    isWorktree: probe.isWorktree,
    branch,
    head,
    dirty: status.length > 0,
    status,
    remotes,
    submodules,
    worktrees,
    caches,
    artifacts,
  };
}

export async function ensureWorkspace(
  request: WorkspaceEnsureRequest,
  cwd?: string,
): Promise<WorkspaceEnsureResult> {
  requireText(request.path, "path is required");
  requireText(request.ref, "ref is required");
  const probe = await requireCheckout(request.path, cwd);
  const mainPath = probe.mainPath;
  const dirtyMain = await isDirty(mainPath);
  const mainBranch = await readBranch(mainPath);
  const mainHead = await readHead(mainPath);
  const fetched = request.fetch === false ? false : await fetchRepo(mainPath, request.ref);
  const head = await resolveCommit(mainPath, request.ref);
  const snapshot: EnsureSnapshot = {
    ref: request.ref,
    head,
    fetched,
    dirtyMain,
    mainBranch,
    mainHead,
    mainPath,
  };

  for (const worktree of await readWorktrees(mainPath)) {
    if (samePath(worktree.path, mainPath) || !(await pathExists(worktree.path))) {
      continue;
    }
    if (await isCleanMatchingHead(worktree.path, head, worktree.head)) {
      return reuseEnsureResult(worktree.path, snapshot);
    }
  }

  const destination = await worktreeDestination(mainPath, head, request.worktreePath, cwd);
  if (await pathExists(destination)) {
    if (await isReusableCheckout(destination, head)) {
      return reuseEnsureResult(destination, snapshot);
    }
    throw new Error(
      `refusing to overwrite existing path ${destination}; it is dirty, on another SHA, or not a reusable worktree`,
    );
  }

  await mkdir(path.dirname(destination), { recursive: true });
  await gitOk(mainPath, ["worktree", "add", "--detach", destination, head], 60_000);
  return ensureResult(destination, snapshot, false, await initSubmodules(destination));
}

export async function artifactsWorkspace(
  request: WorkspaceArtifactsRequest,
  cwd?: string,
): Promise<WorkspaceArtifactsResult> {
  requireText(request.path, "path is required");
  requireText(request.sha, "sha is required");
  const probe = await requireCheckout(request.path, cwd);
  const head = await readHead(probe.path);
  const artifacts = await collectArtifacts(await relatedSearchRoots(probe), request.sha);
  return {
    path: probe.path,
    sha: request.sha,
    head,
    matchesHead: headsMatch(head, request.sha),
    artifacts,
    matching: artifacts.filter((artifact) => artifact.matchesHead),
    caches: await collectCaches(probe.path),
  };
}

export async function occupancyWorkspace(
  request: WorkspaceOccupancyRequest,
  jobs: JobRecord[],
  cwd?: string,
): Promise<WorkspaceOccupancyResult> {
  const targetPath = request.path?.trim() ? resolveAgainst(request.path, cwd) : undefined;
  const relatedJobs = jobs
    .filter((job) => job.status === "running")
    .filter((job) => {
      if (!targetPath) {
        return true;
      }
      return isInside(targetPath, job.cwd) || processTouchesPath(`${job.command} ${job.args.join(" ")}`, targetPath);
    })
    .map((job) => ({
      jobId: job.jobId,
      sessionId: job.sessionId,
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      pid: job.pid,
    }));

  const processes = (await listProcesses())
    .map((item) => ({
      pid: item.pid,
      name: item.name,
      command: item.command,
      kind: processKind(item.name, item.command),
    }))
    .filter((item) => item.kind !== "other")
    .filter((item) => item.kind === "cowork" || processTouchesPath(item.command, targetPath));

  const cowork = processes.filter((item) => item.kind === "cowork");
  const compileBusy =
    relatedJobs.length > 0 || processes.some((item) => item.kind === "compile" || item.kind === "test");
  return {
    path: targetPath ?? null,
    busy: compileBusy || cowork.length > 0,
    compileBusy,
    desktopExclusive: cowork.length > 0,
    jobs: relatedJobs,
    processes,
    cowork,
  };
}

function pickMainCheckout(checkouts: WorkspaceCheckout[], query: string): WorkspaceCheckout {
  const mains = checkouts.filter((checkout) => !checkout.isWorktree);
  const pool = mains.length > 0 ? mains : checkouts;
  const exact = pool.find(
    (checkout) =>
      samePath(checkout.path, query) ||
      checkout.remotes.some((remote) => normalizeRepoUrl(remote.url) === normalizeRepoUrl(query)),
  );
  const picked = exact ?? pool[0];
  if (!picked) {
    throw new Error(
      `no existing checkout matched "${query}". Clone is not performed; discover a local repo first.`,
    );
  }
  return picked;
}

export async function prepareWorkspace(
  request: WorkspacePrepareRequest,
  jobs: JobRecord[],
  cwd?: string,
): Promise<WorkspacePrepareResult> {
  requireText(request.query, "query is required");
  requireText(request.ref, "ref is required");
  const discovered = await discoverWorkspace(
    { query: request.query, roots: request.roots, limit: MAX_WORKSPACE_DISCOVER_LIMIT },
    cwd,
  );
  const checkout = pickMainCheckout(discovered.checkouts, request.query);
  const ensured = await ensureWorkspace(
    {
      path: checkout.mainPath,
      ref: request.ref,
      worktreePath: request.worktreePath,
      fetch: request.fetch,
    },
    cwd,
  );
  const [inspect, artifacts, occupancy] = await Promise.all([
    inspectWorkspace({ path: ensured.path }, cwd),
    artifactsWorkspace({ path: ensured.path, sha: ensured.head }, cwd),
    occupancyWorkspace({ path: ensured.path }, jobs, cwd),
  ]);
  return {
    compilePath: ensured.path,
    reused: ensured.reused,
    checkout,
    ensure: ensured,
    inspect,
    artifacts,
    occupancy,
  };
}
