#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { AgentClient } from "./client.js";
import { cliDiscoveryWaitMs, refreshUntilDevice } from "./cli-runtime.js";
import { loadConfig, loadStoredConfig, saveConfig } from "./config.js";
import { createMcpServer, startMcpRuntime } from "./mcp-server.js";
import { preferredLanAddress } from "./net.js";
import { confirmPendingPair, pairingStores } from "./pairing.js";
import { startPeer, type PeerRuntime } from "./peer.js";
import type {
  DeviceRecord,
  ExecResult,
  JobLogsRequest,
  ScreenshotResult,
} from "./protocol.js";
import {
  callShell,
  readShellMeta,
  shellIsRunning,
  startShellServer,
  type ShellRequest,
} from "./shell.js";
import { downloadPath, uploadPath } from "./transfer.js";
import {
  maybeAutoUpdate,
  restartCurrentProcess,
  startAutoUpdateWatch,
} from "./update.js";

function printHelp(): void {
  console.error(`multi-platform-connect (mpc)

Usage:
  mpc mcp                         Start this peer as an MCP server over stdio
  mpc agent [--port 17890]        Start an equal LAN peer
  mpc devices                     List discovered LAN peers
  mpc screenshot [--device id]    Capture a peer screen to a file
  mpc exec [--device id] -- cmd   Run a command on a peer
  mpc shell --device id           Keep one process and control session open
  mpc job start|status|logs|wait|stop|list
                                  Manage background commands on a peer
  mpc cat --path <remote>         Read a remote file chunk
  mpc ls --path <remote>          List a remote directory
  mpc put --local <path> --remote <path>
                                  Upload a local file or directory
  mpc get --remote <path> [--local <path>]
                                  Download a remote file or directory
  mpc ps [--query text]           List processes on a peer
  mpc kill --pid <n>              Stop a process on a peer
  mpc token                       Print this peer token
  mpc peer add <host:port>        Remember a peer that mDNS cannot find
  mpc access [all|whitelist]      Show or set the incoming access mode
  mpc whitelist [add|remove id]   List or edit the pairing whitelist
  mpc pair pending                Show pending first-connection codes
  mpc pair confirm <code>         Confirm a pending 6-digit pairing code
  mpc update                      Pull the latest GitHub version if it is newer

Environment:
  MPC_TOKEN          Override this peer token
  MPC_AGENT_PORT     Override the peer port
  MPC_DEVICE_NAME    Override the advertised device name
  MPC_PEERS          Comma-separated host:port list
  MPC_NO_LOCAL_AGENT Set to 1 to skip auto-starting the local peer
  MPC_NO_AUTO_UPDATE Set to 1 to skip checking GitHub for a newer version
`);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function onShutdown(close: () => Promise<void>): void {
  async function shutdown(): Promise<void> {
    await close();
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function withPeerRuntime<T>(
  run: (runtime: PeerRuntime) => Promise<T>,
  deviceId?: string,
): Promise<T> {
  const config = await loadConfig();
  const runtime = await startPeer({
    startLocalAgent: false,
    waitMs: cliDiscoveryWaitMs(deviceId, config),
  });
  try {
    if (deviceId) {
      await refreshUntilDevice(runtime, deviceId);
    }
    return await run(runtime);
  } finally {
    await runtime.close();
  }
}

async function withShellResult<T>(
  deviceId: string | undefined,
  request: ShellRequest,
  timeoutMs?: number,
): Promise<T | undefined> {
  if (!deviceId) {
    return undefined;
  }
  return (await callShell(deviceId, request, timeoutMs)) as T | undefined;
}

async function withRemoteControl<T>(
  runtime: PeerRuntime,
  deviceId: string | undefined,
  run: (device: DeviceRecord, client: AgentClient, sessionId: string) => Promise<T>,
): Promise<T> {
  const device = runtime.registry.resolve(deviceId);
  const client = runtime.registry.clientFor(device);
  const session = await client.createControlSession();
  try {
    return await run(device, client, session.sessionId);
  } finally {
    await client.endControlSession(session.sessionId).catch(() => undefined);
  }
}

function optionalNumber(value: string | undefined): number | undefined {
  return value ? Number(value) : undefined;
}

function parseFileEncoding(value: string | undefined): "utf8" | "base64" | undefined {
  if (value === "utf8" || value === "base64") {
    return value;
  }
  return undefined;
}

function splitArgv(argv: string[]): { flagArgs: string[]; commandArgs: string[] } {
  const separator = argv.indexOf("--");
  if (separator === -1) {
    return { flagArgs: argv, commandArgs: [] };
  }
  return {
    flagArgs: argv.slice(0, separator),
    commandArgs: argv.slice(separator + 1),
  };
}

function parseCommand(
  commandArgs: string[],
  positionals: string[],
): { command: string; args: string[]; shell: boolean } {
  return {
    command: commandArgs[0] ?? positionals.join(" ").trim(),
    args: commandArgs.length > 1 ? commandArgs.slice(1) : [],
    shell: commandArgs.length === 0,
  };
}

async function withRemoteDeviceSession<T>(
  deviceId: string | undefined,
  run: (device: DeviceRecord, client: AgentClient, sessionId: string) => Promise<T>,
): Promise<T> {
  return withPeerRuntime(async (runtime) => withRemoteControl(runtime, deviceId, run), deviceId);
}

async function withRemoteSession(
  deviceId: string | undefined,
  run: (client: AgentClient, sessionId: string) => Promise<void>,
): Promise<void> {
  await withRemoteDeviceSession(deviceId, async (_device, client, sessionId) => {
    await run(client, sessionId);
  });
}

async function writeShellOrRemote(
  deviceId: string | undefined,
  request: ShellRequest,
  run: (client: AgentClient, sessionId: string) => Promise<unknown>,
  timeoutMs?: number,
): Promise<void> {
  const shelled = await withShellResult(deviceId, request, timeoutMs);
  if (shelled) {
    writeJson(shelled);
    return;
  }
  await withRemoteSession(deviceId, async (client, sessionId) => {
    writeJson(await run(client, sessionId));
  });
}

async function writeScreenshot(
  shot: ScreenshotResult,
  out: string | undefined,
  device: {
    sessionId?: string;
    deviceId?: string;
    name?: string;
    platform?: string;
  },
): Promise<void> {
  const extension = shot.mimeType === "image/jpeg" ? "jpg" : "png";
  const outPath = path.resolve(out ?? `mpc-screenshot.${extension}`);
  await writeFile(outPath, Buffer.from(shot.data, "base64"));
  writeJson({
    sessionId: device.sessionId,
    deviceId: device.deviceId,
    name: device.name,
    platform: device.platform,
    mimeType: shot.mimeType,
    width: shot.width,
    height: shot.height,
    bytes: shot.bytes,
    path: outPath,
  });
}

function writeExecResult(
  sessionId: string | undefined,
  device: { id?: string; name?: string; platform?: string },
  result: ExecResult,
): void {
  writeJson({
    sessionId,
    device: {
      id: device.id,
      name: device.name,
      platform: device.platform,
    },
    result,
  });
  if (result.exitCode && result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
}

async function applyStartupUpdate(): Promise<void> {
  const result = await maybeAutoUpdate();
  if (result.updated) {
    await restartCurrentProcess();
  }
}

async function runMcp(): Promise<void> {
  await applyStartupUpdate();
  const runtime = await startMcpRuntime();
  const handle = serveStdio(() => createMcpServer(runtime));
  console.error("mpc MCP server running on stdio");
  const stopWatch = startAutoUpdateWatch(async () => {
    await handle.close();
    await runtime.close();
    await restartCurrentProcess();
  });
  onShutdown(async () => {
    stopWatch();
    await handle.close();
    await runtime.close();
  });
}

async function runAgent(argv: string[]): Promise<void> {
  await applyStartupUpdate();
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      name: { type: "string" },
      host: { type: "string" },
    },
  });
  const config = await loadConfig();
  if (values.name) {
    const stored = await loadStoredConfig();
    stored.deviceName = values.name;
    await saveConfig(stored);
    config.deviceName = values.name;
  }
  const runtime = await startPeer({
    host: values.host,
    port: values.port ? Number(values.port) : config.agentPort,
    deviceName: config.deviceName,
  });
  console.error(`lan: http://${preferredLanAddress()}:${runtime.localPort}`);
  console.error("This peer can control other devices and can be controlled by them.");
  console.error(
    runtime.config.accessMode === "whitelist"
      ? "Access mode is whitelist. The first connection shows a 6-digit code on both machines."
      : "Access mode is all. The first connection from another LAN peer is allowed after a prompt.",
  );
  console.error("Keep this process running so other peers can reach this device.");
  const stopWatch = startAutoUpdateWatch(async () => {
    await runtime.close();
    await restartCurrentProcess();
  });
  onShutdown(async () => {
    stopWatch();
    await runtime.close();
  });
}

async function runDevices(): Promise<void> {
  await withPeerRuntime(async (runtime) => {
    writeJson(runtime.registry.list());
  });
}

async function runScreenshot(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      out: { type: "string" },
    },
  });
  const shelled = await withShellResult<ScreenshotResult>(values.device, { op: "screenshot" }, 25_000);
  if (shelled) {
    const meta = values.device ? await readShellMeta(values.device) : undefined;
    await writeScreenshot(shelled, values.out, {
      sessionId: meta?.sessionId,
      deviceId: meta?.deviceId ?? values.device,
      name: meta?.name,
      platform: meta?.platform,
    });
    return;
  }
  await withRemoteDeviceSession(values.device, async (device, client, sessionId) => {
    const shot = await client.screenshot(20_000, sessionId);
    await writeScreenshot(shot, values.out, {
      sessionId,
      deviceId: device.id,
      name: device.name,
      platform: device.platform,
    });
  });
}

async function runExec(argv: string[]): Promise<void> {
  const { flagArgs, commandArgs } = splitArgv(argv);
  const { values, positionals } = parseArgs({
    args: flagArgs,
    options: {
      device: { type: "string" },
      cwd: { type: "string" },
      timeout: { type: "string" },
    },
    allowPositionals: true,
  });
  const { command, args, shell } = parseCommand(commandArgs, positionals);
  if (!command) {
    throw new Error("Usage: mpc exec [--device id] -- <command> [args...]");
  }

  const timeoutMs = optionalNumber(values.timeout);
  const execRequest = {
    command,
    args,
    cwd: values.cwd,
    timeoutMs,
    shell,
  };
  const shelled = await withShellResult<ExecResult>(
    values.device,
    { op: "exec", ...execRequest },
    (timeoutMs ?? 60_000) + 10_000,
  );
  if (shelled) {
    const meta = values.device ? await readShellMeta(values.device) : undefined;
    writeExecResult(
      meta?.sessionId,
      {
        id: meta?.deviceId ?? values.device,
        name: meta?.name,
        platform: meta?.platform,
      },
      shelled,
    );
    return;
  }

  await withRemoteDeviceSession(values.device, async (device, client, sessionId) => {
    const result = await client.exec(execRequest, undefined, sessionId);
    writeExecResult(
      sessionId,
      {
        id: device.id,
        name: device.name,
        platform: device.platform,
      },
      result,
    );
  });
}

async function runJob(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const { flagArgs, commandArgs } = splitArgv(rest);
  const { values, positionals } = parseArgs({
    args: flagArgs,
    options: {
      device: { type: "string" },
      cwd: { type: "string" },
      timeout: { type: "string" },
      id: { type: "string" },
      offset: { type: "string" },
      limit: { type: "string" },
      tail: { type: "string" },
      stream: { type: "string" },
    },
    allowPositionals: true,
  });

  const jobId = values.id ?? positionals[0];
  if (action === "start") {
    const { command, args, shell } = parseCommand(commandArgs, positionals);
    if (!command) {
      throw new Error("Usage: mpc job start [--device id] -- <command> [args...]");
    }
    const startRequest = {
      command,
      args,
      cwd: values.cwd,
      timeoutMs: optionalNumber(values.timeout),
      shell,
    };
    await writeShellOrRemote(
      values.device,
      { op: "job.start", ...startRequest },
      (client, sessionId) => client.startJob(startRequest, sessionId),
    );
    return;
  }
  if (action === "list") {
    await writeShellOrRemote(values.device, { op: "job.list" }, (client, sessionId) =>
      client.listJobs(sessionId),
    );
    return;
  }

  if (!jobId) {
    throw new Error("Usage: mpc job status|logs|wait|stop --id <jobId>");
  }
  if (action === "status") {
    await writeShellOrRemote(values.device, { op: "job.status", jobId }, (client, sessionId) =>
      client.getJob(jobId, sessionId),
    );
    return;
  }
  if (action === "logs") {
    const logsRequest: JobLogsRequest = {
      stream: values.stream as JobLogsRequest["stream"],
      offset: optionalNumber(values.offset),
      limit: optionalNumber(values.limit),
      tailBytes: optionalNumber(values.tail),
    };
    await writeShellOrRemote(
      values.device,
      { op: "job.logs", jobId, ...logsRequest },
      (client, sessionId) => client.jobLogs(jobId, logsRequest, sessionId),
    );
    return;
  }
  if (action === "wait") {
    const timeoutMs = optionalNumber(values.timeout) ?? 30_000;
    await writeShellOrRemote(
      values.device,
      { op: "job.wait", jobId, timeoutMs },
      (client, sessionId) => client.waitJob(jobId, timeoutMs, sessionId),
      timeoutMs + 10_000,
    );
    return;
  }
  if (action === "stop") {
    await writeShellOrRemote(values.device, { op: "job.stop", jobId }, (client, sessionId) =>
      client.stopJob(jobId, sessionId),
    );
    return;
  }
  throw new Error("Usage: mpc job start|status|logs|wait|stop|list");
}

async function runCat(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      path: { type: "string" },
      offset: { type: "string" },
      limit: { type: "string" },
      encoding: { type: "string" },
    },
  });
  const remotePath = values.path;
  if (!remotePath) {
    throw new Error("Usage: mpc cat [--device id] --path <remote-path>");
  }
  const readRequest = {
    path: remotePath,
    offset: optionalNumber(values.offset),
    limit: optionalNumber(values.limit),
    encoding: parseFileEncoding(values.encoding),
  };
  await writeShellOrRemote(values.device, { op: "cat", ...readRequest }, (client, sessionId) =>
    client.readFile(readRequest, sessionId),
  );
}

async function runLs(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      path: { type: "string" },
    },
  });
  const remotePath = values.path;
  if (!remotePath) {
    throw new Error("Usage: mpc ls [--device id] --path <remote-path>");
  }
  await writeShellOrRemote(values.device, { op: "ls", path: remotePath }, (client, sessionId) =>
    client.listDir(remotePath, sessionId),
  );
}

async function runPut(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      local: { type: "string" },
      remote: { type: "string" },
    },
  });
  const localPath = values.local;
  const remotePath = values.remote;
  if (!localPath || !remotePath) {
    throw new Error("Usage: mpc put [--device id] --local <path> --remote <path>");
  }
  await writeShellOrRemote(
    values.device,
    { op: "put", localPath, remotePath },
    (client, sessionId) => uploadPath(client, sessionId, localPath, remotePath),
    130_000,
  );
}

async function runGet(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      local: { type: "string" },
      remote: { type: "string" },
    },
  });
  const remotePath = values.remote;
  if (!remotePath) {
    throw new Error("Usage: mpc get [--device id] --remote <path> [--local <path>]");
  }
  const localPath = values.local ?? path.resolve("mpc-downloads", path.basename(remotePath));
  await writeShellOrRemote(
    values.device,
    { op: "get", remotePath, localPath },
    (client, sessionId) => downloadPath(client, sessionId, remotePath, localPath),
    130_000,
  );
}

async function runPs(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      query: { type: "string" },
    },
  });
  await writeShellOrRemote(values.device, { op: "ps", query: values.query }, (client, sessionId) =>
    client.listProcesses(values.query, sessionId),
  );
}

async function runKill(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
      pid: { type: "string" },
      tree: { type: "boolean" },
      force: { type: "boolean" },
    },
  });
  const pid = values.pid;
  if (!pid) {
    throw new Error("Usage: mpc kill [--device id] --pid <n> [--force]");
  }
  const killRequest = {
    pid: Number(pid),
    tree: values.tree,
    force: values.force,
  };
  await writeShellOrRemote(values.device, { op: "kill", ...killRequest }, (client, sessionId) =>
    client.killProcess(killRequest, sessionId),
  );
}

async function runShell(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      device: { type: "string" },
    },
  });
  if (!values.device) {
    throw new Error("Usage: mpc shell --device <id>");
  }
  if (await shellIsRunning(values.device)) {
    const meta = await readShellMeta(values.device);
    writeJson({
      ok: true,
      reused: true,
      deviceId: values.device,
      sessionId: meta?.sessionId,
      socket: meta?.socketPath,
      ...(meta ?? {}),
    });
    return;
  }

  await withPeerRuntime(async (runtime) => {
    const device = runtime.registry.resolve(values.device);
    const client = runtime.registry.clientFor(device);
    const session = await client.createControlSession();
    const handle = await startShellServer({
      deviceId: device.id,
      name: device.name,
      platform: device.platform,
      sessionId: session.sessionId,
      client,
    });
    writeJson({
      ok: true,
      shell: true,
      deviceId: device.id,
      name: device.name,
      platform: device.platform,
      sessionId: session.sessionId,
      socket: handle.socketPath,
    });
    await new Promise<void>((resolve) => {
      onShutdown(async () => {
        await handle.close();
        await client.endControlSession(session.sessionId).catch(() => undefined);
        resolve();
      });
    });
  }, values.device);
}

async function runToken(): Promise<void> {
  const config = await loadConfig();
  process.stdout.write(`${config.token}\n`);
}

async function runPeer(argv: string[]): Promise<void> {
  const [action, peer] = argv;
  if (action !== "add" || !peer) {
    throw new Error("Usage: mpc peer add <host:port>");
  }
  const stored = await loadStoredConfig();
  if (!stored.peers.includes(peer)) {
    stored.peers.push(peer);
    await saveConfig(stored);
  }
  writeJson(stored.peers);
}

async function runAccess(argv: string[]): Promise<void> {
  const stored = await loadStoredConfig();
  const mode = argv[0];
  if (!mode) {
    writeJson({ accessMode: stored.accessMode });
    return;
  }
  if (mode !== "all" && mode !== "whitelist") {
    throw new Error("Usage: mpc access [all|whitelist]");
  }
  stored.accessMode = mode;
  await saveConfig(stored);
  writeJson({ accessMode: stored.accessMode });
}

async function runWhitelist(argv: string[]): Promise<void> {
  const stored = await loadStoredConfig();
  const [action, deviceId] = argv;
  if (!action) {
    writeJson({ whitelist: stored.pairedPeers });
    return;
  }
  if ((action !== "add" && action !== "remove") || !deviceId) {
    throw new Error("Usage: mpc whitelist [add|remove <device-id>]");
  }
  if (action === "add" && !stored.pairedPeers.includes(deviceId)) {
    stored.pairedPeers.push(deviceId);
  }
  if (action === "remove") {
    stored.pairedPeers = stored.pairedPeers.filter((item) => item !== deviceId);
  }
  await saveConfig(stored);
  writeJson({ whitelist: stored.pairedPeers });
}

async function runPairing(argv: string[]): Promise<void> {
  const [action, code] = argv;
  if (action === "pending") {
    const stored = await loadStoredConfig();
    writeJson({ pendingPairs: stored.pendingPairs });
    return;
  }
  if (action !== "confirm" || !code) {
    throw new Error("Usage: mpc pair pending | mpc pair confirm <code>");
  }
  const pending = await confirmPendingPair(code, pairingStores(true));
  const latest = await loadStoredConfig();
  writeJson({ confirmed: pending.deviceId, whitelist: latest.pairedPeers });
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printHelp();
      return;
    case "mcp":
      await runMcp();
      return;
    case "agent":
      await runAgent(rest);
      return;
    case "update":
      writeJson(await maybeAutoUpdate({ manual: true }));
      return;
    case "devices":
      await runDevices();
      return;
    case "screenshot":
      await runScreenshot(rest);
      return;
    case "exec":
      await runExec(rest);
      return;
    case "shell":
      await runShell(rest);
      return;
    case "job":
      await runJob(rest);
      return;
    case "cat":
      await runCat(rest);
      return;
    case "ls":
      await runLs(rest);
      return;
    case "put":
      await runPut(rest);
      return;
    case "get":
      await runGet(rest);
      return;
    case "ps":
      await runPs(rest);
      return;
    case "kill":
      await runKill(rest);
      return;
    case "token":
      await runToken();
      return;
    case "peer":
      await runPeer(rest);
      return;
    case "access":
      await runAccess(rest);
      return;
    case "whitelist":
      await runWhitelist(rest);
      return;
    case "pair":
      if (rest[0] === "add") {
        await runPeer(rest);
        return;
      }
      await runPairing(rest);
      return;
    default:
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
