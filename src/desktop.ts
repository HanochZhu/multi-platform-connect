import { agentDesktopAvailable, runAgentDesktop } from "./agent-desktop.js";
import {
  MAX_DESKTOP_CLICKABLES,
  type DesktopClickable,
  type DesktopInspectRequest,
  type DesktopInspectResult,
  type DesktopSnapshot,
  type DesktopWindow,
} from "./protocol.js";

interface RawWindow {
  id?: string;
  app_name?: string;
  title?: string;
  pid?: number;
  is_focused?: boolean;
  visible?: boolean;
  accessible?: boolean;
  bounds?: { x?: number; y?: number; width?: number; height?: number };
}

interface RawNode {
  ref_id?: string;
  role?: string;
  name?: string;
  available_actions?: string[];
  bounds?: { x?: number; y?: number; width?: number; height?: number };
  children?: RawNode[];
}

interface RawSnapshot {
  app?: string;
  snapshot_id?: string;
  ref_count?: number;
  complete?: boolean;
  tree?: RawNode;
}

const CLICKABLE_ACTION = /click|press|toggle|check|select|expand|type|set/i;
const CLICKABLE_ROLES = new Set(["button", "link", "textbox"]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundsOf(
  bounds: { x?: number; y?: number; width?: number; height?: number } | undefined,
): DesktopWindow["bounds"] {
  if (!bounds) {
    return undefined;
  }
  return {
    x: Number(bounds.x ?? 0),
    y: Number(bounds.y ?? 0),
    width: Number(bounds.width ?? 0),
    height: Number(bounds.height ?? 0),
  };
}

function mapWindow(window: RawWindow): DesktopWindow {
  return {
    id: String(window.id ?? ""),
    appName: String(window.app_name ?? ""),
    title: String(window.title ?? ""),
    pid: typeof window.pid === "number" ? window.pid : null,
    focused: Boolean(window.is_focused),
    visible: Boolean(window.visible),
    accessible: window.accessible !== false,
    bounds: boundsOf(window.bounds),
  };
}

function isClickable(node: RawNode): boolean {
  const actions = node.available_actions ?? [];
  return (
    actions.some((action) => CLICKABLE_ACTION.test(action)) ||
    CLICKABLE_ROLES.has(node.role ?? "")
  );
}

function collectClickable(node: RawNode | undefined, into: DesktopClickable[]): void {
  if (!node || into.length >= MAX_DESKTOP_CLICKABLES) {
    return;
  }
  if (node.ref_id && isClickable(node)) {
    into.push({
      ref: node.ref_id,
      role: node.role ?? "",
      name: node.name ?? "",
      actions: node.available_actions ?? [],
      bounds: boundsOf(node.bounds),
    });
  }
  for (const child of node.children ?? []) {
    collectClickable(child, into);
    if (into.length >= MAX_DESKTOP_CLICKABLES) {
      return;
    }
  }
}

export async function listDesktopWindows(app?: string): Promise<DesktopWindow[]> {
  if (!agentDesktopAvailable()) {
    throw new Error("agent-desktop is not available");
  }
  const args = ["list-windows"];
  if (app?.trim()) {
    args.push("--app", app.trim());
  }
  const windows = await runAgentDesktop<RawWindow[]>(args, 10_000);
  return (Array.isArray(windows) ? windows : []).map(mapWindow);
}

export async function snapshotDesktop(
  request: DesktopInspectRequest = {},
  sessionId?: string,
): Promise<DesktopSnapshot> {
  if (!agentDesktopAvailable()) {
    throw new Error("agent-desktop is not available");
  }
  const args = [
    "snapshot",
    "-i",
    "--compact",
    "--include-bounds",
    "--max-depth",
    "8",
    "--timeout-ms",
    "15000",
  ];
  if (sessionId) {
    args.push("--session", sessionId);
  }
  if (request.windowId?.trim()) {
    args.push("--window-id", request.windowId.trim());
  } else if (request.app?.trim()) {
    args.push("--app", request.app.trim());
  }
  let data: RawSnapshot;
  try {
    data = await runAgentDesktop<RawSnapshot>(args, 20_000);
  } catch (error) {
    if (!/TIMEOUT/i.test(errorMessage(error))) {
      throw error;
    }
    data = await runAgentDesktop<RawSnapshot>(args, 20_000);
  }
  const clickable: DesktopClickable[] = [];
  collectClickable(data.tree, clickable);
  return {
    app: data.app,
    snapshotId: data.snapshot_id,
    windowId: request.windowId,
    refCount: Number(data.ref_count ?? clickable.length),
    complete: data.complete !== false,
    clickable,
    tree: request.includeTree ? data.tree : undefined,
  };
}

export async function inspectDesktop(
  request: DesktopInspectRequest = {},
  sessionId?: string,
): Promise<DesktopInspectResult> {
  if (!agentDesktopAvailable()) {
    return { windows: [], error: "agent-desktop is not available" };
  }
  try {
    const windows = await listDesktopWindows(request.app);
    const focused = windows.find((window) => window.focused) ?? windows.find((window) => window.visible);
    const snapshot = await snapshotDesktop(
      {
        ...request,
        windowId: request.windowId ?? focused?.id,
        app: request.app ?? focused?.appName,
      },
      sessionId,
    );
    return { windows, snapshot };
  } catch (error) {
    try {
      return {
        windows: await listDesktopWindows(request.app),
        error: errorMessage(error),
      };
    } catch (windowError) {
      return {
        windows: [],
        error: errorMessage(windowError),
      };
    }
  }
}
