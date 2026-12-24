import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { agentDesktopAvailable, captureAgentDesktopScreenshot } from "./agent-desktop.js";
import { MAX_SCREENSHOT_BYTES, type ScreenshotResult } from "./protocol.js";

function readImageSize(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        break;
      }
      const marker = buffer[offset + 1];
      const size = buffer.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + size;
    }
  }
  return undefined;
}

function run(
  command: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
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
      resolve({ code, stdout, stderr });
    });
  });
}

async function commandExists(command: string): Promise<boolean> {
  const checker = os.platform() === "win32" ? "where" : "which";
  try {
    const result = await run(checker, [command], 5_000);
    return result.code === 0;
  } catch {
    return false;
  }
}

export function screenshotSupported(): boolean {
  const platform = os.platform();
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

async function captureMac(filePath: string): Promise<void> {
  const result = await run("screencapture", ["-x", "-t", "png", filePath]);
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() ||
        "screencapture failed. Grant Screen Recording permission to the terminal or Node process.",
    );
  }
}

async function captureLinux(filePath: string): Promise<void> {
  const candidates: Array<[string, string[]]> = [
    ["grim", [filePath]],
    ["gnome-screenshot", ["-f", filePath]],
    ["scrot", [filePath]],
    ["import", ["-window", "root", filePath]],
  ];
  const errors: string[] = [];
  for (const [command, args] of candidates) {
    if (!(await commandExists(command))) {
      continue;
    }
    const result = await run(command, args);
    if (result.code === 0) {
      return;
    }
    errors.push(`${command}: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  throw new Error(
    errors.length > 0
      ? `Linux screenshot failed: ${errors.join("; ")}`
      : "No Linux screenshot tool found. Install grim, gnome-screenshot, scrot, or ImageMagick import.",
  );
}

async function captureWindows(filePath: string): Promise<void> {
  const escapedPath = filePath.replace(/\\/g, "\\\\");
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bmp)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bmp.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bmp.Dispose()
`;
  const result = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || "Windows screenshot failed");
  }
}

async function convertToJpeg(pngPath: string, jpegPath: string): Promise<boolean> {
  if (os.platform() === "darwin" && (await commandExists("sips"))) {
    const result = await run("sips", [
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      "70",
      pngPath,
      "--out",
      jpegPath,
    ]);
    if (result.code === 0) {
      return true;
    }
  }

  if (await commandExists("magick")) {
    const result = await run("magick", [pngPath, "-quality", "70", jpegPath]);
    if (result.code === 0) {
      return true;
    }
  }

  return false;
}

async function maybeCompress(
  pngPath: string,
  workDir: string,
): Promise<{ filePath: string; mimeType: "image/png" | "image/jpeg" }> {
  const info = await stat(pngPath);
  if (info.size <= MAX_SCREENSHOT_BYTES) {
    return { filePath: pngPath, mimeType: "image/png" };
  }

  const jpegPath = path.join(workDir, "screenshot.jpg");
  if (await convertToJpeg(pngPath, jpegPath)) {
    return { filePath: jpegPath, mimeType: "image/jpeg" };
  }
  return { filePath: pngPath, mimeType: "image/png" };
}

async function captureToFile(filePath: string): Promise<void> {
  if (agentDesktopAvailable()) {
    try {
      await captureAgentDesktopScreenshot(filePath);
      return;
    } catch {
      // Fall back to the platform screenshot tool.
    }
  }
  switch (os.platform()) {
    case "darwin":
      await captureMac(filePath);
      return;
    case "linux":
      await captureLinux(filePath);
      return;
    case "win32":
      await captureWindows(filePath);
      return;
    default:
      throw new Error(`Screenshot is not supported on ${os.platform()}`);
  }
}

export async function captureScreenshot(): Promise<ScreenshotResult> {
  if (!screenshotSupported()) {
    throw new Error(`Screenshot is not supported on ${os.platform()}`);
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), "mpc-shot-"));
  const pngPath = path.join(workDir, "screenshot.png");
  try {
    await captureToFile(pngPath);
    const captured = await maybeCompress(pngPath, workDir);
    const buffer = await readFile(captured.filePath);
    const size = readImageSize(buffer);
    return {
      mimeType: captured.mimeType,
      data: buffer.toString("base64"),
      width: size?.width,
      height: size?.height,
      bytes: buffer.byteLength,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
