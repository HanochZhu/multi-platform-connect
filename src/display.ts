import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { agentDesktopAvailable, getAgentDesktopDisplay } from "./agent-desktop.js";
import type { DisplayInfo } from "./protocol.js";

const DARWIN_HELPER = fileURLToPath(new URL("../helpers/darwin_input.py", import.meta.url));

interface ProcessOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}

export function computerUseSupported(): boolean {
  const platform = os.platform();
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

function collectProcess(
  child: ReturnType<typeof spawn>,
  timeoutMs?: number,
): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill("SIGKILL");
          }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      resolve({ stdout, stderr, code });
    });
  });
}

export async function runJsonProcess(
  command: string,
  args: string[],
  input: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const child = spawn(command, args, { windowsHide: true });
  const output = collectProcess(child, timeoutMs);
  child.stdin?.end(JSON.stringify(input));
  const { stdout, stderr, code } = await output;
  let payload: Record<string, unknown>;
  try {
    payload = stdout.trim() ? (JSON.parse(stdout) as Record<string, unknown>) : {};
  } catch (error) {
    throw new Error(
      stderr.trim() || (error instanceof Error ? error.message : `${command} returned invalid JSON`),
    );
  }
  if (code !== 0 || payload.error) {
    throw new Error(String(payload.error || stderr.trim() || `${command} exited ${code}`));
  }
  return payload;
}

export async function runDarwinHelper(
  command: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return runJsonProcess("python3", [DARWIN_HELPER], command);
}

export async function runPowerShellJson(
  script: string,
  processLabel: string,
): Promise<Record<string, unknown>> {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
  });
  const { stdout, stderr, code } = await collectProcess(child);
  if (code !== 0) {
    throw new Error(stderr.trim() || `${processLabel} exited ${code}`);
  }
  return JSON.parse(stdout) as Record<string, unknown>;
}

async function linuxDisplay(): Promise<DisplayInfo> {
  const script = `
import json, os, subprocess, shutil
info = {"pixelWidth": 0, "pixelHeight": 0, "pointWidth": 0, "pointHeight": 0, "scale": 1, "originX": 0, "originY": 0, "cursor": {"x": 0, "y": 0}}
if shutil.which("xdotool"):
    geo = subprocess.check_output(["xdotool", "getdisplaygeometry"], text=True).split()
    loc = subprocess.check_output(["xdotool", "getmouselocation", "--shell"], text=True)
    values = dict(line.split("=", 1) for line in loc.splitlines() if "=" in line)
    info["pixelWidth"] = info["pointWidth"] = int(geo[0])
    info["pixelHeight"] = info["pointHeight"] = int(geo[1])
    info["cursor"] = {"x": int(values.get("X", 0)), "y": int(values.get("Y", 0))}
print(json.dumps(info))
`;
  return normalizeDisplay(await runJsonProcess("python3", ["-c", script], {}));
}

async function windowsDisplay(): Promise<DisplayInfo> {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$cursor = [System.Windows.Forms.Cursor]::Position
@{
  pixelWidth = $bounds.Width
  pixelHeight = $bounds.Height
  pointWidth = $bounds.Width
  pointHeight = $bounds.Height
  scale = 1
  originX = $bounds.X
  originY = $bounds.Y
  cursor = @{ x = $cursor.X; y = $cursor.Y }
} | ConvertTo-Json -Compress
`;
  return normalizeDisplay(await runPowerShellJson(script, "process"));
}

function normalizeDisplay(raw: Record<string, unknown>): DisplayInfo {
  const cursor = (raw.cursor ?? {}) as { x?: number; y?: number };
  return {
    pixelWidth: Number(raw.pixelWidth ?? 0),
    pixelHeight: Number(raw.pixelHeight ?? 0),
    pointWidth: Number(raw.pointWidth ?? raw.pixelWidth ?? 0),
    pointHeight: Number(raw.pointHeight ?? raw.pixelHeight ?? 0),
    scale: Number(raw.scale ?? 1),
    originX: Number(raw.originX ?? 0),
    originY: Number(raw.originY ?? 0),
    cursor: { x: Number(cursor.x ?? 0), y: Number(cursor.y ?? 0) },
    coordinateSpace: "pixel",
  };
}

async function nativeDisplayInfo(): Promise<DisplayInfo> {
  switch (os.platform()) {
    case "darwin": {
      const display = normalizeDisplay(await runDarwinHelper({ op: "display" }));
      return {
        ...display,
        cursor: {
          x: display.cursor.x * display.scale,
          y: display.cursor.y * display.scale,
        },
      };
    }
    case "linux":
      return linuxDisplay();
    case "win32":
      return windowsDisplay();
    default:
      throw new Error(`Computer use is not supported on ${os.platform()}`);
  }
}

async function nativeCursor(): Promise<DisplayInfo["cursor"]> {
  try {
    return (await nativeDisplayInfo()).cursor;
  } catch {
    return { x: 0, y: 0 };
  }
}

export async function getDisplayInfo(): Promise<DisplayInfo> {
  if (agentDesktopAvailable()) {
    try {
      const desktop = await getAgentDesktopDisplay();
      return {
        ...desktop,
        cursor: await nativeCursor(),
        coordinateSpace: "pixel",
      };
    } catch {
      // Fall back to the platform helper when agent-desktop cannot read displays.
    }
  }
  return nativeDisplayInfo();
}

export function toPoint(
  display: DisplayInfo,
  x: number,
  y: number,
  coordinateSpace: "pixel" | "point" = "pixel",
): { x: number; y: number } {
  if (coordinateSpace === "point") {
    return { x, y };
  }
  const scaleX = display.pixelWidth > 0 ? display.pointWidth / display.pixelWidth : 1;
  const scaleY = display.pixelHeight > 0 ? display.pointHeight / display.pixelHeight : 1;
  return { x: x * scaleX, y: y * scaleY };
}
