import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { KillProcessRequest, KillProcessResult, ProcessInfo } from "./protocol.js";

const execFileAsync = promisify(execFile);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function parseUnixProcesses(stdout: string): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) {
      continue;
    }
    const command = match[4]?.trim() ?? "";
    const executable = command.split(/\s+/)[0] ?? "";
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      user: match[3],
      name: executable.split(/[\\/]/).pop() || executable,
      command,
    });
  }
  return processes;
}

function asProcessArray(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter(isRecord);
  }
  if (isRecord(value)) {
    return [value];
  }
  return [];
}

function parseWindowsProcesses(stdout: string): ProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }
  return asProcessArray(JSON.parse(trimmed) as unknown).flatMap((entry) => {
    const pid = Number(entry.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) {
      return [];
    }
    const command = typeof entry.CommandLine === "string" ? entry.CommandLine : "";
    const name = typeof entry.Name === "string" ? entry.Name : command;
    return [
      {
        pid,
        ppid: Number(entry.ParentProcessId) || 0,
        name,
        command: command || name,
      },
    ];
  });
}

export async function listProcesses(query?: string): Promise<ProcessInfo[]> {
  const processes =
    process.platform === "win32" ? await listWindowsProcesses() : await listUnixProcesses();
  const needle = query?.trim().toLowerCase();
  const filtered = needle
    ? processes.filter(
        (item) =>
          item.name.toLowerCase().includes(needle) || item.command.toLowerCase().includes(needle),
      )
    : processes;
  return filtered.sort((a, b) => a.pid - b.pid);
}

async function listUnixProcesses(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,user=,command="], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return parseUnixProcesses(stdout);
}

async function listWindowsProcesses(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress",
    ],
    { maxBuffer: 8 * 1024 * 1024, windowsHide: true },
  );
  return parseWindowsProcesses(stdout);
}

function collectDescendants(processes: ProcessInfo[], rootPid: number): number[] {
  const children = new Map<number, number[]>();
  for (const item of processes) {
    const list = children.get(item.ppid) ?? [];
    list.push(item.pid);
    children.set(item.ppid, list);
  }
  const ordered: number[] = [];
  const stack = [...(children.get(rootPid) ?? [])];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined) {
      break;
    }
    ordered.push(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return ordered;
}

function signalPid(pid: number, force: boolean): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    process.kill(pid, force ? "SIGKILL" : "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

async function killWindowsPid(pid: number, tree: boolean, force: boolean): Promise<void> {
  const args = ["/PID", String(pid)];
  if (tree) {
    args.push("/T");
  }
  if (force) {
    args.push("/F");
  }
  try {
    await execFileAsync("taskkill", args, { windowsHide: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/not found|no running instance|not exist/i.test(message)) {
      throw error;
    }
  }
}

export async function killProcess(request: KillProcessRequest): Promise<KillProcessResult> {
  const pid = Number(request.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error("pid must be a positive integer");
  }
  if (pid === process.pid) {
    throw new Error("refusing to kill the mpc peer process");
  }

  const tree = request.tree !== false;
  const force = request.force === true;
  const processes = await listProcesses();
  const target = processes.find((item) => item.pid === pid);
  if (!target) {
    throw new Error(`process ${pid} was not found`);
  }

  const killed = tree ? [...collectDescendants(processes, pid), pid] : [pid];
  if (process.platform === "win32") {
    await killWindowsPid(pid, tree, force);
  } else {
    for (const childPid of killed) {
      if (childPid === process.pid) {
        continue;
      }
      signalPid(childPid, force);
    }
  }

  return { ok: true, pid, tree, force, killed };
}

export async function killProcessTree(pid: number, force = true): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return;
  }
  try {
    await killProcess({ pid, tree: true, force });
  } catch (error) {
    if (error instanceof Error && /was not found/.test(error.message)) {
      return;
    }
    throw error;
  }
}
