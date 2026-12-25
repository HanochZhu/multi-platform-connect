import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { CoordinateSpace, DisplayInfo, InputRequest } from "./protocol.js";

const require = createRequire(import.meta.url);

interface AgentDesktopError {
  code?: string;
  message?: string;
}

interface AgentDesktopEnvelope<T> {
  ok: boolean;
  command?: string;
  data?: T;
  error?: AgentDesktopError;
}

interface AgentDesktopDisplay {
  bounds?: { x?: number; y?: number; width?: number; height?: number };
  id?: string;
  is_primary?: boolean;
  scale?: number;
}

export interface AgentDesktopDisplayMetrics {
  pixelWidth: number;
  pixelHeight: number;
  pointWidth: number;
  pointHeight: number;
  scale: number;
  originX: number;
  originY: number;
}

function platformBinaryNames(): string[] {
  const platform = os.platform();
  const arch = os.arch();
  if (platform === "win32") {
    return [`agent-desktop-win32-${arch}.exe`, "agent-desktop.exe", "agent-desktop"];
  }
  return [`agent-desktop-${platform}-${arch}`, "agent-desktop"];
}

function existingFile(filePath: string | undefined): string | undefined {
  return filePath && existsSync(filePath) ? filePath : undefined;
}

function resolveFromPackage(): string | undefined {
  try {
    const packageJson = require.resolve("agent-desktop/package.json");
    const binDir = path.join(path.dirname(packageJson), "bin");
    for (const name of platformBinaryNames()) {
      const candidate = existingFile(path.join(binDir, name));
      if (candidate) {
        return candidate;
      }
    }
  } catch {
    // The optional agent-desktop package may be missing.
  }
  return undefined;
}

function resolveFromPath(): string | undefined {
  const pathValue = process.env.PATH ?? "";
  const names =
    os.platform() === "win32"
      ? ["agent-desktop.exe", "agent-desktop.cmd", "agent-desktop"]
      : ["agent-desktop"];
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    for (const name of names) {
      const candidate = existingFile(path.join(directory, name));
      if (candidate) {
        return candidate;
      }
    }
  }
  return undefined;
}

export function resolveAgentDesktopBinary(): string | undefined {
  return (
    existingFile(process.env.MPC_AGENT_DESKTOP?.trim()) ??
    resolveFromPackage() ??
    resolveFromPath()
  );
}

export function agentDesktopAvailable(): boolean {
  return Boolean(resolveAgentDesktopBinary());
}

function collectProcess(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

export async function runAgentDesktop<T>(
  args: string[],
  timeoutMs = 15_000,
): Promise<T> {
  const binary = resolveAgentDesktopBinary();
  if (!binary) {
    throw new Error("agent-desktop is not available");
  }
  const child = spawn(binary, args, { windowsHide: true });
  const { stdout, stderr, code } = await collectProcess(child, timeoutMs);
  let envelope: AgentDesktopEnvelope<T>;
  try {
    envelope = stdout.trim()
      ? (JSON.parse(stdout) as AgentDesktopEnvelope<T>)
      : { ok: false };
  } catch (error) {
    throw new Error(
      stderr.trim() ||
        (error instanceof Error ? error.message : "agent-desktop returned invalid JSON"),
    );
  }
  if (code !== 0 || !envelope.ok) {
    const detail = envelope.error?.message || stderr.trim() || `agent-desktop exited ${code}`;
    const prefix = envelope.error?.code ? `${envelope.error.code}: ` : "";
    throw new Error(`${prefix}${detail}`);
  }
  return envelope.data as T;
}

function primaryDisplay(displays: AgentDesktopDisplay[]): AgentDesktopDisplay {
  return displays.find((display) => display.is_primary) ?? displays[0] ?? {};
}

export async function getAgentDesktopDisplay(): Promise<AgentDesktopDisplayMetrics> {
  const displays = await runAgentDesktop<AgentDesktopDisplay[]>(["list-displays"]);
  if (!Array.isArray(displays) || displays.length === 0) {
    throw new Error("agent-desktop returned no displays");
  }
  const primary = primaryDisplay(displays);
  const pointWidth = Number(primary.bounds?.width ?? 0);
  const pointHeight = Number(primary.bounds?.height ?? 0);
  const scale = Number(primary.scale ?? 1) || 1;
  return {
    pixelWidth: Math.round(pointWidth * scale),
    pixelHeight: Math.round(pointHeight * scale),
    pointWidth,
    pointHeight,
    scale,
    originX: Number(primary.bounds?.x ?? 0),
    originY: Number(primary.bounds?.y ?? 0),
  };
}

export async function captureAgentDesktopScreenshot(filePath: string): Promise<void> {
  await runAgentDesktop(["screenshot", "--screen", "0", filePath], 20_000);
}

export function toAgentDesktopPixel(
  display: Pick<DisplayInfo, "pixelWidth" | "pixelHeight" | "pointWidth" | "pointHeight">,
  x: number,
  y: number,
  coordinateSpace: CoordinateSpace = "pixel",
): { x: number; y: number } {
  if (coordinateSpace === "pixel") {
    return { x, y };
  }
  const scaleX = display.pointWidth > 0 ? display.pixelWidth / display.pointWidth : 1;
  const scaleY = display.pointHeight > 0 ? display.pixelHeight / display.pointHeight : 1;
  return { x: x * scaleX, y: y * scaleY };
}

function roundedXy(point: { x: number; y: number }): string {
  return `${Math.round(point.x)},${Math.round(point.y)}`;
}

function xyFlag(point: { x: number; y: number }): string {
  return `--xy=${roundedXy(point)}`;
}

function currentPixel(display: DisplayInfo, request: InputRequest): { x: number; y: number } {
  if (request.x === undefined || request.y === undefined) {
    return display.cursor;
  }
  return toAgentDesktopPixel(display, request.x, request.y, request.coordinateSpace ?? "pixel");
}

function mapModifier(modifier: string): string {
  switch (modifier.toLowerCase()) {
    case "command":
    case "cmd":
    case "meta":
    case "win":
      return "cmd";
    case "control":
    case "ctrl":
      return "ctrl";
    case "option":
    case "alt":
      return "alt";
    case "shift":
      return "shift";
    default:
      return modifier.toLowerCase();
  }
}

function mapKey(key: string): string {
  switch (key.toLowerCase()) {
    case "enter":
      return "return";
    case "esc":
      return "escape";
    default:
      return key.toLowerCase();
  }
}

export async function performAgentDesktopInput(
  request: InputRequest,
  display: DisplayInfo,
): Promise<void> {
  const space = request.coordinateSpace ?? "pixel";

  switch (request.action) {
    case "move": {
      if (request.x === undefined || request.y === undefined) {
        throw new Error("move requires x and y");
      }
      const point = toAgentDesktopPixel(display, request.x, request.y, space);
      await runAgentDesktop(["--headed", "mouse-move", xyFlag(point)]);
      return;
    }
    case "click": {
      const point = currentPixel(display, request);
      await runAgentDesktop([
        "--headed",
        "mouse-click",
        xyFlag(point),
        "--button",
        request.button ?? "left",
        "--count",
        String(request.clickCount ?? 1),
      ]);
      return;
    }
    case "drag": {
      if (
        request.fromX === undefined ||
        request.fromY === undefined ||
        request.toX === undefined ||
        request.toY === undefined
      ) {
        throw new Error("drag requires fromX, fromY, toX, and toY");
      }
      const from = toAgentDesktopPixel(display, request.fromX, request.fromY, space);
      const to = toAgentDesktopPixel(display, request.toX, request.toY, space);
      await runAgentDesktop([
        "--headed",
        "drag",
        `--from-xy=${roundedXy(from)}`,
        `--to-xy=${roundedXy(to)}`,
      ]);
      return;
    }
    case "scroll": {
      const point = currentPixel(display, request);
      await runAgentDesktop([
        "--headed",
        "mouse-wheel",
        "--x",
        String(Math.round(point.x)),
        "--y",
        String(Math.round(point.y)),
        "--dx",
        String(request.deltaX ?? 0),
        "--dy",
        String(request.deltaY ?? 0),
      ]);
      return;
    }
    case "key": {
      if (!request.key) {
        throw new Error("key requires key");
      }
      const combo = [...(request.modifiers ?? []).map(mapModifier), mapKey(request.key)].join("+");
      await runAgentDesktop(["--headed", "press", combo]);
      return;
    }
    case "type":
      if (request.ref) {
        await runAgentDesktop(["type", request.ref, request.text ?? ""]);
        return;
      }
      throw new Error("agent-desktop type requires a snapshot ref");
    default:
      throw new Error(`Unknown action: ${request.action}`);
  }
}

function withSession(sessionId: string | undefined, args: string[]): string[] {
  return sessionId ? ["--session", sessionId, ...args] : args;
}

export async function clickAgentDesktopRef(ref: string, sessionId?: string): Promise<unknown> {
  return runAgentDesktop(withSession(sessionId, ["click", ref]));
}

export async function typeAgentDesktopRef(
  ref: string,
  text: string,
  sessionId?: string,
): Promise<unknown> {
  return runAgentDesktop(withSession(sessionId, ["type", ref, text]));
}
