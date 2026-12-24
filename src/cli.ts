#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { AgentClient } from "./client.js";
import { loadConfig, loadStoredConfig, saveConfig } from "./config.js";
import { createMcpServer, startMcpRuntime } from "./mcp-server.js";
import { preferredLanAddress } from "./net.js";
import { confirmPendingPair, pairingStores } from "./pairing.js";
import { startPeer, type PeerRuntime } from "./peer.js";
import type { DeviceRecord } from "./protocol.js";

function printHelp(): void {
  console.error(`multi-platform-connect (mpc)

Usage:
  mpc mcp                         Start this peer as an MCP server over stdio
  mpc agent [--port 17890]        Start an equal LAN peer
  mpc devices                     List discovered LAN peers
  mpc screenshot [--device id]    Capture a peer screen to a file
  mpc exec [--device id] -- cmd   Run a command on a peer
  mpc token                       Print this peer token
  mpc peer add <host:port>        Remember a peer that mDNS cannot find
  mpc access [all|whitelist]      Show or set the incoming access mode
  mpc whitelist [add|remove id]   List or edit the pairing whitelist
  mpc pair pending                Show pending first-connection codes
  mpc pair confirm <code>         Confirm a pending 6-digit pairing code

Environment:
  MPC_TOKEN          Override this peer token
  MPC_AGENT_PORT     Override the peer port
  MPC_DEVICE_NAME    Override the advertised device name
  MPC_PEERS          Comma-separated host:port list
  MPC_NO_LOCAL_AGENT Set to 1 to skip auto-starting the local peer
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

async function withPeerRuntime<T>(run: (runtime: PeerRuntime) => Promise<T>): Promise<T> {
  const runtime = await startPeer({ startLocalAgent: false, waitMs: 1_500 });
  try {
    return await run(runtime);
  } finally {
    await runtime.close();
  }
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

async function runMcp(): Promise<void> {
  const runtime = await startMcpRuntime();
  const handle = serveStdio(() => createMcpServer(runtime));
  console.error("mpc MCP server running on stdio");
  onShutdown(async () => {
    await handle.close();
    await runtime.close();
  });
}

async function runAgent(argv: string[]): Promise<void> {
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
  onShutdown(() => runtime.close());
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
  await withPeerRuntime(async (runtime) => {
    await withRemoteControl(runtime, values.device, async (device, client, sessionId) => {
      const shot = await client.screenshot(20_000, sessionId);
      const extension = shot.mimeType === "image/jpeg" ? "jpg" : "png";
      const outPath = path.resolve(values.out ?? `mpc-screenshot.${extension}`);
      await writeFile(outPath, Buffer.from(shot.data, "base64"));
      writeJson({
        sessionId,
        deviceId: device.id,
        name: device.name,
        platform: device.platform,
        mimeType: shot.mimeType,
        width: shot.width,
        height: shot.height,
        bytes: shot.bytes,
        path: outPath,
      });
    });
  });
}

async function runExec(argv: string[]): Promise<void> {
  const separator = argv.indexOf("--");
  const flagArgs = separator === -1 ? argv : argv.slice(0, separator);
  const commandArgs = separator === -1 ? [] : argv.slice(separator + 1);
  const { values, positionals } = parseArgs({
    args: flagArgs,
    options: {
      device: { type: "string" },
      cwd: { type: "string" },
      timeout: { type: "string" },
    },
    allowPositionals: true,
  });
  const command = commandArgs[0] ?? positionals.join(" ").trim();
  const args = commandArgs.length > 1 ? commandArgs.slice(1) : [];
  if (!command) {
    throw new Error("Usage: mpc exec [--device id] -- <command> [args...]");
  }

  await withPeerRuntime(async (runtime) => {
    await withRemoteControl(runtime, values.device, async (device, client, sessionId) => {
      const result = await client.exec(
        {
          command,
          args,
          cwd: values.cwd,
          timeoutMs: values.timeout ? Number(values.timeout) : undefined,
          shell: commandArgs.length === 0,
        },
        undefined,
        sessionId,
      );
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
    });
  });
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
    case "devices":
      await runDevices();
      return;
    case "screenshot":
      await runScreenshot(rest);
      return;
    case "exec":
      await runExec(rest);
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
