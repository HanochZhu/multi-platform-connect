import { createReadStream } from "node:fs";
import { mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_FILE_READ_BYTES,
  MAX_FILE_READ_BYTES,
  MAX_FILE_TRANSFER_BYTES,
  type FileListResult,
  type FileReadRequest,
  type FileReadResult,
  type FileStatResult,
} from "./protocol.js";

function requirePath(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error("path is required");
  }
  return path.resolve(trimmed);
}

function fileType(stats: { isFile(): boolean; isDirectory(): boolean }): FileStatResult["type"] {
  if (stats.isFile()) {
    return "file";
  }
  if (stats.isDirectory()) {
    return "directory";
  }
  return "other";
}

function clampReadLimit(limit: number | undefined): number {
  if (!limit || Number.isNaN(limit)) {
    return DEFAULT_FILE_READ_BYTES;
  }
  return Math.min(Math.max(1, Math.floor(limit)), MAX_FILE_READ_BYTES);
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

export async function statPath(targetPath: string): Promise<FileStatResult> {
  const resolved = requirePath(targetPath);
  const stats = await stat(resolved);
  return {
    path: resolved,
    name: path.basename(resolved),
    type: fileType(stats),
    size: stats.size,
    mtime: stats.mtime.toISOString(),
  };
}

export async function listDirectory(targetPath: string): Promise<FileListResult> {
  const resolved = requirePath(targetPath);
  const stats = await stat(resolved);
  if (!stats.isDirectory()) {
    throw new Error(`path is not a directory: ${resolved}`);
  }
  const names = await readdir(resolved);
  const entries = await Promise.all(
    names.map(async (name) => {
      const entryPath = path.join(resolved, name);
      const entryStats = await stat(entryPath);
      return {
        name,
        path: entryPath,
        type: fileType(entryStats),
        size: entryStats.size,
        mtime: entryStats.mtime.toISOString(),
      };
    }),
  );
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { path: resolved, entries };
}

export async function readFileChunk(request: FileReadRequest): Promise<FileReadResult> {
  const resolved = requirePath(request.path);
  const stats = await stat(resolved);
  if (!stats.isFile()) {
    throw new Error(`path is not a file: ${resolved}`);
  }
  const offset = Math.min(Math.max(0, Math.floor(request.offset ?? 0)), stats.size);
  const limit = clampReadLimit(request.limit);
  const length = Math.min(limit, stats.size - offset);
  const handle = await open(resolved, "r");
  try {
    const buffer = Buffer.alloc(length);
    if (length > 0) {
      await handle.read(buffer, 0, length, offset);
    }
    const encoding =
      request.encoding ?? (looksBinary(buffer) ? "base64" : "utf8");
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

export async function makeDirectory(targetPath: string): Promise<FileStatResult> {
  const resolved = requirePath(targetPath);
  await mkdir(resolved, { recursive: true });
  return statPath(resolved);
}

export async function writeUploadedFile(targetPath: string, data: Buffer): Promise<FileStatResult> {
  if (data.byteLength > MAX_FILE_TRANSFER_BYTES) {
    throw new Error(`file exceeds ${MAX_FILE_TRANSFER_BYTES} bytes`);
  }
  const resolved = requirePath(targetPath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, data);
  return statPath(resolved);
}

export async function openDownload(targetPath: string): Promise<{
  stat: FileStatResult;
  stream: ReturnType<typeof createReadStream>;
}> {
  const info = await statPath(targetPath);
  if (info.type !== "file") {
    throw new Error(`path is not a file: ${info.path}`);
  }
  if (info.size > MAX_FILE_TRANSFER_BYTES) {
    throw new Error(`file exceeds ${MAX_FILE_TRANSFER_BYTES} bytes`);
  }
  return {
    stat: info,
    stream: createReadStream(info.path),
  };
}
