import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentClient } from "./client.js";
import type { FileStatResult } from "./protocol.js";

export interface TransferResult {
  localPath: string;
  remotePath: string;
  files: number;
  bytes: number;
  entries: FileStatResult[];
}

function joinRemote(base: string, name: string): string {
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${separator}${name}`;
}

function createTransferResult(localPath: string, remotePath: string): TransferResult {
  return {
    localPath,
    remotePath,
    files: 0,
    bytes: 0,
    entries: [],
  };
}

function recordFile(result: TransferResult, file: FileStatResult): void {
  result.files += 1;
  result.bytes += file.size;
  result.entries.push(file);
}

async function uploadRecursive(
  client: AgentClient,
  sessionId: string,
  localPath: string,
  remotePath: string,
  result: TransferResult,
): Promise<void> {
  const stats = await stat(localPath);
  if (stats.isDirectory()) {
    await client.mkdirRemote(remotePath, sessionId);
    const names = await readdir(localPath);
    for (const name of names) {
      await uploadRecursive(
        client,
        sessionId,
        path.join(localPath, name),
        joinRemote(remotePath, name),
        result,
      );
    }
    return;
  }
  if (!stats.isFile()) {
    throw new Error(`unsupported local path: ${localPath}`);
  }
  recordFile(result, await client.uploadFile(localPath, remotePath, sessionId));
}

async function downloadRecursive(
  client: AgentClient,
  sessionId: string,
  remotePath: string,
  localPath: string,
  result: TransferResult,
): Promise<void> {
  const info = await client.statFile(remotePath, sessionId);
  if (info.type === "directory") {
    await mkdir(localPath, { recursive: true });
    const listing = await client.listDir(remotePath, sessionId);
    for (const entry of listing.entries) {
      await downloadRecursive(
        client,
        sessionId,
        entry.path,
        path.join(localPath, entry.name),
        result,
      );
    }
    return;
  }
  if (info.type !== "file") {
    throw new Error(`unsupported remote path: ${remotePath}`);
  }
  recordFile(result, await client.downloadFile(remotePath, localPath, sessionId));
}

export async function uploadPath(
  client: AgentClient,
  sessionId: string,
  localPath: string,
  remotePath: string,
): Promise<TransferResult> {
  const resolvedLocal = path.resolve(localPath);
  const result = createTransferResult(resolvedLocal, remotePath);
  await uploadRecursive(client, sessionId, resolvedLocal, remotePath, result);
  return result;
}

export async function downloadPath(
  client: AgentClient,
  sessionId: string,
  remotePath: string,
  localPath: string,
): Promise<TransferResult> {
  const resolvedLocal = path.resolve(localPath);
  const result = createTransferResult(resolvedLocal, remotePath);
  await downloadRecursive(client, sessionId, remotePath, resolvedLocal, result);
  return result;
}
