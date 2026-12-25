import os from "node:os";
import {
  agentDesktopAvailable,
  clickAgentDesktopRef,
  performAgentDesktopInput,
  typeAgentDesktopRef,
} from "./agent-desktop.js";
import {
  getDisplayInfo,
  runDarwinHelper,
  runJsonProcess,
  runPowerShellJson,
  toPoint,
} from "./display.js";
import type { DisplayInfo, InputRequest, InputResult } from "./protocol.js";

function currentPoint(display: DisplayInfo, request: InputRequest): { x: number; y: number } {
  if (request.x === undefined || request.y === undefined) {
    return toPoint(display, display.cursor.x, display.cursor.y, "pixel");
  }
  return toPoint(display, request.x, request.y, request.coordinateSpace ?? "pixel");
}

async function runLinux(command: Record<string, unknown>): Promise<Record<string, unknown>> {
  const script = `
import json, shutil, subprocess, sys
cmd = json.load(sys.stdin)
if not shutil.which("xdotool"):
    raise SystemExit("xdotool is required for Linux computer use")
op = cmd["op"]
if op == "move":
    subprocess.check_call(["xdotool", "mousemove", str(int(cmd["x"])), str(int(cmd["y"]))])
elif op == "click":
    button = {"left": "1", "middle": "2", "right": "3"}[cmd.get("button", "left")]
    subprocess.check_call(["xdotool", "mousemove", str(int(cmd["x"])), str(int(cmd["y"]))])
    for _ in range(int(cmd.get("clickCount", 1))):
        subprocess.check_call(["xdotool", "click", button])
elif op == "drag":
    button = {"left": "1", "middle": "2", "right": "3"}[cmd.get("button", "left")]
    subprocess.check_call(["xdotool", "mousemove", str(int(cmd["fromX"])), str(int(cmd["fromY"]))])
    subprocess.check_call(["xdotool", "mousedown", button])
    subprocess.check_call(["xdotool", "mousemove", str(int(cmd["toX"])), str(int(cmd["toY"]))])
    subprocess.check_call(["xdotool", "mouseup", button])
elif op == "scroll":
    subprocess.check_call(["xdotool", "mousemove", str(int(cmd["x"])), str(int(cmd["y"]))])
    delta_y = int(cmd.get("deltaY", 0))
    button = "4" if delta_y > 0 else "5"
    for _ in range(abs(delta_y) or 1):
        subprocess.check_call(["xdotool", "click", button])
elif op == "type":
    subprocess.check_call(["xdotool", "type", "--", cmd.get("text", "")])
elif op == "key":
    modifiers = cmd.get("modifiers") or []
    key = cmd["key"]
    combo = "+".join([*modifiers, key])
    subprocess.check_call(["xdotool", "key", combo])
else:
    raise SystemExit(f"Unknown op: {op}")
print(json.dumps({"ok": True}))
`;
  return runJsonProcess("python3", ["-c", script], command);
}

async function runWindows(command: Record<string, unknown>): Promise<Record<string, unknown>> {
  const payload = JSON.stringify(command).replace(/'/g, "''");
  const script = `
$cmd = '${payload}' | ConvertFrom-Json
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MpcInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(int dwFlags, int dx, int dy, int dwData, int dwExtraInfo);
}
"@
function Move-To($x, $y) { [MpcInput]::SetCursorPos([int]$x, [int]$y) | Out-Null }
$LEFTDOWN=0x02; $LEFTUP=0x04; $RIGHTDOWN=0x08; $RIGHTUP=0x10; $MIDDLEDOWN=0x20; $MIDDLEUP=0x40; $WHEEL=0x0800
switch ($cmd.op) {
  "move" { Move-To $cmd.x $cmd.y }
  "click" {
    Move-To $cmd.x $cmd.y
    $down = $LEFTDOWN; $up = $LEFTUP
    if ($cmd.button -eq "right") { $down = $RIGHTDOWN; $up = $RIGHTUP }
    if ($cmd.button -eq "middle") { $down = $MIDDLEDOWN; $up = $MIDDLEUP }
    $count = 1
    if ($cmd.clickCount) { $count = [int]$cmd.clickCount }
    for ($i=0; $i -lt $count; $i++) {
      [MpcInput]::mouse_event($down, 0, 0, 0, 0)
      [MpcInput]::mouse_event($up, 0, 0, 0, 0)
    }
  }
  "drag" {
    Move-To $cmd.fromX $cmd.fromY
    [MpcInput]::mouse_event($LEFTDOWN, 0, 0, 0, 0)
    Move-To $cmd.toX $cmd.toY
    [MpcInput]::mouse_event($LEFTUP, 0, 0, 0, 0)
  }
  "scroll" {
    Move-To $cmd.x $cmd.y
    $delta = [int]$cmd.deltaY * 120
    [MpcInput]::mouse_event($WHEEL, 0, 0, $delta, 0)
  }
  "type" {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.SendKeys]::SendWait([string]$cmd.text)
  }
  "key" {
    Add-Type -AssemblyName System.Windows.Forms
    $map = @{
      return="{ENTER}"; enter="{ENTER}"; tab="{TAB}"; escape="{ESC}"; esc="{ESC}";
      backspace="{BACKSPACE}"; delete="{DELETE}"; space=" ";
      left="{LEFT}"; right="{RIGHT}"; up="{UP}"; down="{DOWN}";
      home="{HOME}"; end="{END}"; pageup="{PGUP}"; pagedown="{PGDN}"
    }
    $key = [string]$cmd.key
    $send = $key
    if ($map.ContainsKey($key.ToLower())) { $send = $map[$key.ToLower()] }
    $prefix = ""
    foreach ($mod in @($cmd.modifiers)) {
      switch ($mod.ToLower()) {
        "shift" { $prefix += "+" }
        "control" { $prefix += "^" }
        "ctrl" { $prefix += "^" }
        "alt" { $prefix += "%" }
        "option" { $prefix += "%" }
        "command" { $prefix += "^" }
        "cmd" { $prefix += "^" }
      }
    }
    [System.Windows.Forms.SendKeys]::SendWait($prefix + $send)
  }
}
@{ ok = $true } | ConvertTo-Json -Compress
`;
  return runPowerShellJson(script, "powershell");
}

async function runPlatform(command: Record<string, unknown>): Promise<Record<string, unknown>> {
  switch (os.platform()) {
    case "darwin":
      return runDarwinHelper(command);
    case "linux":
      return runLinux(command);
    case "win32":
      return runWindows(command);
    default:
      throw new Error(`Computer use is not supported on ${os.platform()}`);
  }
}

async function performNativeInput(request: InputRequest, display: DisplayInfo): Promise<void> {
  const space = request.coordinateSpace ?? "pixel";

  switch (request.action) {
    case "move": {
      if (request.x === undefined || request.y === undefined) {
        throw new Error("move requires x and y");
      }
      const point = toPoint(display, request.x, request.y, space);
      await runPlatform({ op: "move", ...point });
      break;
    }
    case "click": {
      const point = currentPoint(display, request);
      await runPlatform({
        op: "click",
        ...point,
        button: request.button ?? "left",
        clickCount: request.clickCount ?? 1,
      });
      break;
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
      const from = toPoint(display, request.fromX, request.fromY, space);
      const to = toPoint(display, request.toX, request.toY, space);
      await runPlatform({
        op: "drag",
        fromX: from.x,
        fromY: from.y,
        toX: to.x,
        toY: to.y,
        button: request.button ?? "left",
      });
      break;
    }
    case "scroll": {
      const point = currentPoint(display, request);
      await runPlatform({
        op: "scroll",
        ...point,
        deltaX: request.deltaX ?? 0,
        deltaY: request.deltaY ?? 0,
      });
      break;
    }
    case "type": {
      if (!request.text) {
        throw new Error("type requires text");
      }
      await runPlatform({ op: "type", text: request.text });
      break;
    }
    case "key": {
      if (!request.key) {
        throw new Error("key requires key");
      }
      await runPlatform({
        op: "key",
        key: request.key,
        modifiers: request.modifiers ?? [],
      });
      break;
    }
    default:
      throw new Error(`Unknown action: ${request.action}`);
  }
}

async function dispatchInput(
  request: InputRequest,
  display: DisplayInfo,
  sessionId?: string,
): Promise<void> {
  if (request.ref) {
    if (!agentDesktopAvailable()) {
      throw new Error("agent-desktop is required to act on a snapshot ref");
    }
    if (request.action === "click") {
      await clickAgentDesktopRef(request.ref, sessionId);
      return;
    }
    if (request.action === "type") {
      if (!request.text) {
        throw new Error("type requires text");
      }
      await typeAgentDesktopRef(request.ref, request.text, sessionId);
      return;
    }
    throw new Error("ref is only supported for click and type");
  }
  if (request.action === "type" || !agentDesktopAvailable()) {
    await performNativeInput(request, display);
    return;
  }
  try {
    await performAgentDesktopInput(request, display);
  } catch {
    await performNativeInput(request, display);
  }
}

export async function performInput(
  request: InputRequest,
  sessionId?: string,
): Promise<InputResult> {
  const display = await getDisplayInfo();
  await dispatchInput(request, display, sessionId);
  return {
    ok: true,
    action: request.action,
    request,
    display: await getDisplayInfo(),
  };
}
