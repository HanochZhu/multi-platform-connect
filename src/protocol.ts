export const SERVICE_TYPE = "mpc-test";
export const BEACON_MAGIC = "mpc-test-v1";
export const DEFAULT_AGENT_PORT = 17890;
export const DEFAULT_BEACON_PORT = 17891;
export const AGENT_VERSION = "0.4.0";
export const MAX_COMMAND_OUTPUT_BYTES = 512 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000;
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

export type DevicePlatform = NodeJS.Platform;

export interface LanAddress {
  iface: string;
  address: string;
  family: "IPv4" | "IPv6";
}

export interface DeviceCapabilities {
  screenshot: boolean;
  exec: boolean;
  shell: boolean;
  computerUse: boolean;
  control: boolean;
}

export interface DisplayInfo {
  pixelWidth: number;
  pixelHeight: number;
  pointWidth: number;
  pointHeight: number;
  scale: number;
  originX: number;
  originY: number;
  cursor: { x: number; y: number };
  coordinateSpace: "pixel";
}

export type MouseButton = "left" | "right" | "middle";
export type CoordinateSpace = "pixel" | "point";
export type InputAction = "move" | "click" | "drag" | "scroll" | "type" | "key";

export interface InputRequest {
  action: InputAction;
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  button?: MouseButton;
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  key?: string;
  modifiers?: string[];
  coordinateSpace?: CoordinateSpace;
}

export interface InputResult {
  ok: true;
  action: InputAction;
  request: InputRequest;
  display: DisplayInfo;
}

export interface DeviceInfo {
  id: string;
  name: string;
  hostname: string;
  platform: DevicePlatform;
  osRelease: string;
  arch: string;
  cpus: number;
  totalMem: number;
  freeMem: number;
  uptimeSec: number;
  username: string;
  homeDir: string;
  lanAddresses: LanAddress[];
  capabilities: DeviceCapabilities;
  agentVersion: string;
  port: number;
}

export interface DeviceRecord extends DeviceInfo {
  host: string;
  online: boolean;
  authorized: boolean;
  lastSeenAt: string;
  source: "local" | "mdns" | "beacon" | "peer" | "probe";
  error?: string;
}

export interface ScreenshotResult {
  mimeType: "image/png" | "image/jpeg";
  data: string;
  width?: number;
  height?: number;
  bytes: number;
}

export interface ExecRequest {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  shell?: boolean;
}

export interface ExecResult {
  command: string;
  args: string[];
  cwd: string;
  shell: boolean;
  timeoutMs: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

export interface BeaconPayload {
  magic: typeof BEACON_MAGIC;
  id: string;
  name: string;
  port: number;
  platform: DevicePlatform;
  arch: string;
  hostname: string;
}

export type AccessMode = "all" | "whitelist";

export interface PairRequest {
  deviceId: string;
  deviceName: string;
}

export interface PairResult {
  ok: true;
  token: string;
  deviceId: string;
  deviceName: string;
}

export interface PairPendingResult {
  ok: false;
  pending: true;
  error: string;
  code: string;
  deviceId: string;
  deviceName: string;
}

export interface PendingPair {
  deviceId: string;
  deviceName: string;
  address?: string;
  code: string;
  createdAt: string;
}

export interface ControlSession {
  sessionId: string;
  deviceId: string;
  controllerId?: string;
  controllerName?: string;
  createdAt: string;
  lastActiveAt: string;
}

export interface CreateControlSessionRequest {
  controllerId?: string;
  controllerName?: string;
}

export interface CreateControlSessionResult {
  ok: true;
  sessionId: string;
  deviceId: string;
  deviceName: string;
  createdAt: string;
}

export interface EndControlSessionResult {
  ok: true;
  sessionId: string;
}

export interface ListControlSessionsResult {
  sessions: ControlSession[];
}

export interface AgentOptions {
  host?: string;
  port?: number;
  token: string;
  deviceId: string;
  deviceName: string;
  advertise?: boolean;
  beaconPort?: number;
}
