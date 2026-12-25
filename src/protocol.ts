export const SERVICE_TYPE = "mpc-test";
export const BEACON_MAGIC = "mpc-test-v1";
export const DEFAULT_AGENT_PORT = 17890;
export const DEFAULT_BEACON_PORT = 17891;
export const AGENT_VERSION = "0.7.0";
export const MAX_COMMAND_OUTPUT_BYTES = 512 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
export const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000;
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_JOB_LOG_READ_BYTES = 64 * 1024;
export const MAX_JOB_LOG_READ_BYTES = 512 * 1024;
export const DEFAULT_JOB_STATUS_TAIL_BYTES = 4_000;
export const DEFAULT_FILE_READ_BYTES = 256 * 1024;
export const MAX_FILE_READ_BYTES = 512 * 1024;
export const MAX_FILE_WRITE_BYTES = 512 * 1024;
export const MAX_FILE_TRANSFER_BYTES = 256 * 1024 * 1024;
export const DEFAULT_FILE_GLOB_LIMIT = 200;
export const MAX_FILE_GLOB_LIMIT = 1_000;
export const DEFAULT_FILE_GREP_LIMIT = 100;
export const MAX_FILE_GREP_LIMIT = 500;
export const MAX_FILE_GREP_FILE_BYTES = 1024 * 1024;
export const MAX_FILE_WALK_FILES = 4_000;
export const DEFAULT_JOB_WAIT_MS = 20_000;
export const MAX_JOB_WAIT_MS = 120_000;
export const MAX_MCP_JOB_WAIT_MS = 25_000;
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_DESKTOP_CLICKABLES = 80;
export const DEFAULT_WORKSPACE_DISCOVER_DEPTH = 4;
export const MAX_WORKSPACE_DISCOVER_DEPTH = 6;
export const DEFAULT_WORKSPACE_DISCOVER_LIMIT = 40;
export const MAX_WORKSPACE_DISCOVER_LIMIT = 100;
export const MAX_WORKSPACE_DISCOVER_DIRS = 2_500;
export const MAX_WORKSPACE_ARTIFACTS = 80;
export const MAX_WORKSPACE_ARTIFACT_WALK = 4_000;
export const DEFAULT_WORKSPACE_ENSURE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_WORKSPACE_PREPARE_TIMEOUT_MS = 6 * 60_000;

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
  desktopInspect: boolean;
  control: boolean;
  jobs: boolean;
  files: boolean;
  processes: boolean;
  workspace: boolean;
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
  ref?: string;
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
  pty?: boolean;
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

export type JobStatus = "running" | "exited" | "stopped";
export type JobLogStream = "stdout" | "stderr" | "combined";

export type StartJobRequest = ExecRequest;

export interface JobRecord {
  jobId: string;
  sessionId?: string;
  pid: number | null;
  command: string;
  args: string[];
  cwd: string;
  shell: boolean;
  pty: boolean;
  timeoutMs: number | null;
  status: JobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  timedOut: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  combinedBytes: number;
  alive: boolean;
  cpuPercent: number | null;
  lastOutputAt: string | null;
  recentOutput: string;
  error?: string;
}

export interface JobEvent {
  jobId: string;
  sessionId?: string;
  command: string;
  status: JobStatus;
  exitCode: number | null;
  endedAt: string;
  recentOutput: string;
}

export interface JobEventsResult {
  events: JobEvent[];
}

export interface JobListResult {
  jobs: JobRecord[];
}

export interface JobLogsRequest {
  stream?: JobLogStream;
  offset?: number;
  limit?: number;
  tailBytes?: number;
}

export interface JobLogsResult {
  jobId: string;
  stream: JobLogStream;
  status: JobStatus;
  offset: number;
  nextOffset: number;
  size: number;
  eof: boolean;
  text: string;
  exitCode: number | null;
}

export interface WaitJobRequest {
  timeoutMs?: number;
}

export interface WaitJobResult {
  job: JobRecord;
  timedOut: boolean;
  completed: boolean;
  logs: JobLogsResult;
}

export interface JobStdinRequest {
  data: string;
  encoding?: "utf8" | "base64";
  end?: boolean;
}

export interface JobStdinResult {
  ok: true;
  jobId: string;
  bytes: number;
}

export interface FileStatResult {
  path: string;
  name: string;
  type: "file" | "directory" | "other";
  size: number;
  mtime: string;
}

export type FileListEntry = FileStatResult;

export interface FileListResult {
  path: string;
  entries: FileListEntry[];
}

export interface FileReadRequest {
  path: string;
  offset?: number;
  limit?: number;
  encoding?: "utf8" | "base64";
}

export interface FileReadResult {
  path: string;
  offset: number;
  nextOffset: number;
  size: number;
  eof: boolean;
  encoding: "utf8" | "base64";
  content: string;
}

export interface FileMkdirRequest {
  path: string;
}

export interface FileWriteRequest {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface FileGlobRequest {
  path?: string;
  pattern: string;
  limit?: number;
}

export interface FileGlobResult {
  path: string;
  pattern: string;
  matches: FileStatResult[];
  truncated: boolean;
}

export interface FileGrepRequest {
  path?: string;
  pattern: string;
  glob?: string;
  regex?: boolean;
  ignoreCase?: boolean;
  limit?: number;
}

export interface FileGrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface FileGrepResult {
  path: string;
  pattern: string;
  matches: FileGrepMatch[];
  truncated: boolean;
  scannedFiles: number;
}

export interface ShellContext {
  sessionId: string;
  cwd: string;
  env: Record<string, string>;
  updatedAt: string;
}

export interface ShellCdRequest {
  path: string;
}

export interface ShellEnvRequest {
  env?: Record<string, string>;
  unset?: string[];
}

export interface DesktopWindow {
  id: string;
  appName: string;
  title: string;
  pid: number | null;
  focused: boolean;
  visible: boolean;
  accessible: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface DesktopClickable {
  ref: string;
  role: string;
  name: string;
  actions: string[];
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface DesktopSnapshot {
  app?: string;
  snapshotId?: string;
  windowId?: string;
  refCount: number;
  complete: boolean;
  clickable: DesktopClickable[];
  tree?: unknown;
}

export interface DesktopInspectRequest {
  app?: string;
  windowId?: string;
  includeTree?: boolean;
}

export interface DesktopInspectResult {
  windows: DesktopWindow[];
  snapshot?: DesktopSnapshot;
  error?: string;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  user?: string;
  name: string;
  command: string;
}

export interface ProcessListResult {
  processes: ProcessInfo[];
}

export interface KillProcessRequest {
  pid: number;
  tree?: boolean;
  force?: boolean;
}

export interface KillProcessResult {
  ok: true;
  pid: number;
  tree: boolean;
  force: boolean;
  killed: number[];
}

export type WorkspaceAction =
  | "discover"
  | "inspect"
  | "ensure"
  | "artifacts"
  | "occupancy"
  | "prepare";

export interface WorkspaceDiscoverRequest {
  query?: string;
  roots?: string[];
  maxDepth?: number;
  limit?: number;
}

export interface WorkspaceRemote {
  name: string;
  url: string;
}

export interface WorkspaceWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

export interface WorkspaceCheckout {
  path: string;
  name: string;
  mainPath: string;
  isWorktree: boolean;
  branch: string | null;
  head: string | null;
  dirty: boolean;
  remotes: WorkspaceRemote[];
  worktrees: WorkspaceWorktree[];
}

export interface WorkspaceDiscoverResult {
  query: string | null;
  roots: string[];
  truncated: boolean;
  scannedDirs: number;
  checkouts: WorkspaceCheckout[];
}

export interface WorkspaceInspectRequest {
  path: string;
}

export interface WorkspaceSubmodule {
  path: string;
  sha: string;
  status: string;
}

export interface WorkspaceCacheEntry {
  kind: "node_modules" | "cargo_target" | "npm" | "cargo" | "electron" | "other";
  path: string;
  exists: boolean;
  mtime: string | null;
  reusable: boolean;
  reason: string;
}

export interface WorkspaceArtifact {
  path: string;
  name: string;
  kind: "binary" | "installer" | "release_dir" | "other";
  size: number;
  mtime: string;
  head: string | null;
  matchesHead: boolean;
}

export interface WorkspaceInspectResult {
  path: string;
  mainPath: string;
  isWorktree: boolean;
  branch: string | null;
  head: string | null;
  dirty: boolean;
  status: string[];
  remotes: WorkspaceRemote[];
  submodules: WorkspaceSubmodule[];
  worktrees: WorkspaceWorktree[];
  caches: WorkspaceCacheEntry[];
  artifacts: WorkspaceArtifact[];
}

export interface WorkspaceEnsureRequest {
  path: string;
  ref: string;
  worktreePath?: string;
  fetch?: boolean;
}

export interface WorkspaceEnsureResult {
  path: string;
  mainPath: string;
  ref: string;
  head: string;
  reused: boolean;
  created: boolean;
  fetched: boolean;
  submodulesInitialized: boolean;
  dirtyMain: boolean;
  mainBranch: string | null;
  mainHead: string | null;
}

export interface WorkspaceArtifactsRequest {
  path: string;
  sha: string;
}

export interface WorkspaceArtifactsResult {
  path: string;
  sha: string;
  head: string | null;
  matchesHead: boolean;
  artifacts: WorkspaceArtifact[];
  matching: WorkspaceArtifact[];
  caches: WorkspaceCacheEntry[];
}

export interface WorkspaceOccupancyRequest {
  path?: string;
}

export interface WorkspaceOccupiedJob {
  jobId: string;
  sessionId?: string;
  command: string;
  cwd: string;
  status: JobStatus;
  pid: number | null;
}

export interface WorkspaceOccupiedProcess {
  pid: number;
  name: string;
  command: string;
  kind: "compile" | "test" | "cowork" | "other";
}

export interface WorkspaceOccupancyResult {
  path: string | null;
  busy: boolean;
  compileBusy: boolean;
  desktopExclusive: boolean;
  jobs: WorkspaceOccupiedJob[];
  processes: WorkspaceOccupiedProcess[];
  cowork: WorkspaceOccupiedProcess[];
}

export interface WorkspacePrepareRequest {
  query: string;
  ref: string;
  roots?: string[];
  worktreePath?: string;
  fetch?: boolean;
}

export interface WorkspacePrepareResult {
  compilePath: string;
  reused: boolean;
  checkout: WorkspaceCheckout;
  ensure: WorkspaceEnsureResult;
  inspect: WorkspaceInspectResult;
  artifacts: WorkspaceArtifactsResult;
  occupancy: WorkspaceOccupancyResult;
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
  inputHolder?: boolean;
  jobCount?: number;
  runningJobs?: number;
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
  inputSessionId: string | null;
  jobs: Array<{
    jobId: string;
    sessionId?: string;
    command: string;
    status: JobStatus;
    pid: number | null;
  }>;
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
