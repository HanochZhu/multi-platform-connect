import { createReadStream, type Stats } from "node:fs";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_FILE_GLOB_LIMIT,
  DEFAULT_FILE_GREP_LIMIT,
  DEFAULT_FILE_READ_BYTES,
  MAX_FILE_GLOB_LIMIT,
  MAX_FILE_GREP_FILE_BYTES,
  MAX_FILE_GREP_LIMIT,
  MAX_FILE_READ_BYTES,
  MAX_FILE_TRANSFER_BYTES,
  MAX_FILE_WALK_FILES,
  MAX_FILE_WRITE_BYTES,
  type FileGlobRequest,
  type FileGlobResult,
  type FileGrepRequest,
  type FileGrepResult,
  type FileListResult,
  type FileReadRequest,
  type FileReadResult,
  type FileStatResult,
  type FileWriteRequest,
} from "./protocol.js";

function requirePath(value: string | undefined, cwd?: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error("path is required");
  }
  return path.resolve(cwd?.trim() || process.cwd(), trimmed);
}

function fileType(stats: Stats): FileStatResult["type"] {
  if (stats.isFile()) {
    return "file";
  }
  if (stats.isDirectory()) {
    return "directory";
  }
  return "other";
}

function fileInfo(targetPath: string, stats: Stats): FileStatResult {
  return {
    path: targetPath,
    name: path.basename(targetPath),
    type: fileType(stats),
    size: stats.size,
    mtime: stats.mtime.toISOString(),
  };
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (!value || Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(value)), max);
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

function assertTransferSize(size: number): void {
  if (size > MAX_FILE_TRANSFER_BYTES) {
    throw new Error(`file exceeds ${MAX_FILE_TRANSFER_BYTES} bytes`);
  }
}

function decodeContent(content: string, encoding: "utf8" | "base64" | undefined): Buffer {
  return Buffer.from(content, encoding === "base64" ? "base64" : "utf8");
}

async function writeResolvedFile(resolved: string, data: Buffer): Promise<FileStatResult> {
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, data);
  return statPath(resolved);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  let source = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index] ?? "";
    if (char === "*" && normalized[index + 1] === "*") {
      source += ".*";
      index += 1;
      if (normalized[index + 1] === "/") {
        index += 1;
      }
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  source += "$";
  return new RegExp(source);
}

function compileGlob(pattern: string): RegExp {
  const expanded = pattern.includes("/") || pattern.includes("**") ? pattern : `**/${pattern}`;
  return globToRegExp(expanded);
}

function relativePosix(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

function globMatches(matcher: RegExp, searchRoot: string, filePath: string): boolean {
  return matcher.test(relativePosix(searchRoot, filePath)) || matcher.test(path.basename(filePath));
}

async function resolveSearchRoot(
  requestedPath: string | undefined,
  cwd?: string,
): Promise<{ root: string; stats: Stats; searchRoot: string }> {
  const root = requirePath(requestedPath?.trim() || ".", cwd);
  const stats = await stat(root);
  return {
    root,
    stats,
    searchRoot: stats.isDirectory() ? root : path.dirname(root),
  };
}

async function walkFiles(
  root: string,
  visit: (filePath: string, stats: Stats) => Promise<boolean> | boolean,
): Promise<number> {
  let scanned = 0;
  const stack = [root];
  while (stack.length > 0 && scanned < MAX_FILE_WALK_FILES) {
    const current = stack.pop();
    if (!current) {
      break;
    }
    let stats: Stats;
    try {
      stats = await stat(current);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      const names = await readdir(current).catch(() => []);
      for (const name of names) {
        if (name === "." || name === "..") {
          continue;
        }
        stack.push(path.join(current, name));
      }
      continue;
    }
    if (!stats.isFile()) {
      continue;
    }
    scanned += 1;
    if (!(await visit(current, stats))) {
      break;
    }
  }
  return scanned;
}

export async function statPath(targetPath: string, cwd?: string): Promise<FileStatResult> {
  const resolved = requirePath(targetPath, cwd);
  return fileInfo(resolved, await stat(resolved));
}

export async function listDirectory(targetPath: string, cwd?: string): Promise<FileListResult> {
  const resolved = requirePath(targetPath, cwd);
  const stats = await stat(resolved);
  if (!stats.isDirectory()) {
    throw new Error(`path is not a directory: ${resolved}`);
  }
  const names = await readdir(resolved);
  const entries = await Promise.all(
    names.map(async (name) => {
      const entryPath = path.join(resolved, name);
      return fileInfo(entryPath, await stat(entryPath));
    }),
  );
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { path: resolved, entries };
}

export async function readFileChunk(request: FileReadRequest, cwd?: string): Promise<FileReadResult> {
  const resolved = requirePath(request.path, cwd);
  const stats = await stat(resolved);
  if (!stats.isFile()) {
    throw new Error(`path is not a file: ${resolved}`);
  }
  const offset = Math.min(Math.max(0, Math.floor(request.offset ?? 0)), stats.size);
  const length = Math.min(
    clampLimit(request.limit, DEFAULT_FILE_READ_BYTES, MAX_FILE_READ_BYTES),
    stats.size - offset,
  );
  const handle = await open(resolved, "r");
  try {
    const buffer = Buffer.alloc(length);
    if (length > 0) {
      await handle.read(buffer, 0, length, offset);
    }
    const encoding = request.encoding ?? (looksBinary(buffer) ? "base64" : "utf8");
    return {
      path: resolved,
      offset,
      nextOffset: offset + length,
      size: stats.size,
      eof: offset + length >= stats.size,
      encoding,
      content: encoding === "base64" ? buffer.toString("base64") : buffer.toString("utf8"),
    };
  } finally {
    await handle.close();
  }
}

export async function makeDirectory(targetPath: string, cwd?: string): Promise<FileStatResult> {
  const resolved = requirePath(targetPath, cwd);
  await mkdir(resolved, { recursive: true });
  return statPath(resolved);
}

export async function writeUploadedFile(
  targetPath: string,
  data: Buffer,
  cwd?: string,
): Promise<FileStatResult> {
  assertTransferSize(data.byteLength);
  return writeResolvedFile(requirePath(targetPath, cwd), data);
}

export async function writeFileContent(
  request: FileWriteRequest,
  cwd?: string,
): Promise<FileStatResult> {
  const data = decodeContent(request.content, request.encoding);
  if (data.byteLength > MAX_FILE_WRITE_BYTES) {
    throw new Error(`file exceeds ${MAX_FILE_WRITE_BYTES} bytes`);
  }
  return writeResolvedFile(requirePath(request.path, cwd), data);
}

export async function globFiles(request: FileGlobRequest, cwd?: string): Promise<FileGlobResult> {
  const pattern = request.pattern?.trim();
  if (!pattern) {
    throw new Error("pattern is required");
  }
  const { searchRoot } = await resolveSearchRoot(request.path, cwd);
  const matcher = compileGlob(pattern);
  const limit = clampLimit(request.limit, DEFAULT_FILE_GLOB_LIMIT, MAX_FILE_GLOB_LIMIT);
  const matches: FileStatResult[] = [];
  await walkFiles(searchRoot, (filePath, stats) => {
    if (globMatches(matcher, searchRoot, filePath)) {
      matches.push(fileInfo(filePath, stats));
    }
    return matches.length < limit;
  });
  matches.sort((a, b) => a.path.localeCompare(b.path));
  return {
    path: searchRoot,
    pattern,
    matches,
    truncated: matches.length >= limit,
  };
}

export async function grepFiles(request: FileGrepRequest, cwd?: string): Promise<FileGrepResult> {
  const pattern = request.pattern ?? "";
  if (!pattern) {
    throw new Error("pattern is required");
  }
  const { root, stats: rootStats, searchRoot } = await resolveSearchRoot(request.path, cwd);
  const globPattern = request.glob?.trim();
  const matcher = globPattern ? compileGlob(globPattern) : undefined;
  const regex = request.regex ? new RegExp(pattern, request.ignoreCase ? "i" : "") : undefined;
  const needle = request.ignoreCase ? pattern.toLowerCase() : pattern;
  const limit = clampLimit(request.limit, DEFAULT_FILE_GREP_LIMIT, MAX_FILE_GREP_LIMIT);
  const matches: FileGrepResult["matches"] = [];

  async function considerFile(filePath: string, stats: Stats): Promise<boolean> {
    if (stats.size > MAX_FILE_GREP_FILE_BYTES) {
      return matches.length < limit;
    }
    if (matcher && !globMatches(matcher, searchRoot, filePath)) {
      return matches.length < limit;
    }
    const buffer = await readFile(filePath);
    if (looksBinary(buffer)) {
      return matches.length < limit;
    }
    const lines = buffer.toString("utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const text = lines[index] ?? "";
      const haystack = request.ignoreCase ? text.toLowerCase() : text;
      const hit = regex ? regex.test(text) : haystack.includes(needle);
      if (regex) {
        regex.lastIndex = 0;
      }
      if (!hit) {
        continue;
      }
      matches.push({ path: filePath, line: index + 1, text });
      if (matches.length >= limit) {
        return false;
      }
    }
    return matches.length < limit;
  }

  let scannedFiles = 0;
  if (rootStats.isFile()) {
    scannedFiles = 1;
    await considerFile(root, rootStats);
  } else {
    scannedFiles = await walkFiles(searchRoot, considerFile);
  }

  return {
    path: root,
    pattern,
    matches,
    truncated: matches.length >= limit,
    scannedFiles,
  };
}

export async function openDownload(
  targetPath: string,
  cwd?: string,
): Promise<{
  stat: FileStatResult;
  stream: ReturnType<typeof createReadStream>;
}> {
  const info = await statPath(targetPath, cwd);
  if (info.type !== "file") {
    throw new Error(`path is not a file: ${info.path}`);
  }
  assertTransferSize(info.size);
  return {
    stat: info,
    stream: createReadStream(info.path),
  };
}
