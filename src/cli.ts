#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig, saveConfig } from "./config.js";
import { createMcpServer, startMcpRuntime } from "./mcp-server.js";
import { preferredLanAddress } from "./net.js";
import { startPeer, type PeerRuntime } from "./peer.js";

function printHelp(): void {
  console.error(`multi-platform-connect

Usage:
  mpc mcp                         Start this peer as an MCP server over stdio
  mpc agent [--port 17890]        Start an equal LAN peer
  mpc devices                     List discovered LAN peers
  mpc screenshot [--device id]    Capture a peer screen to a file
  mpc exec [--device id] -- cmd   Run a command on a peer
  mpc token                       Print the shared LAN token
  mpc peer add <host:port>        Remember a peer that mDNS cannot find

Environment:
  MPC_TOKEN          Override the shared token
  MPC_AGENT_PORT     Override the peer port
  MPC_DEVICE_NAME    Override the advertised device name
  MPC_PEERS          Comma-separated host:port list
  MPC_NO_LOCAL_AGENT Set to 1 to skip auto-starting the local peer
`);
}

function onShutdown(close: () => Promise<void>): void {
  async function shutdown(): Promise<void> {
    await close();
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function withControlSession<T>(run: (runtime: PeerRuntime) => Promise<T>): Promise<T> {
  const runtime = await startPeer({ startLocalAgent: false, waitMs: 1_500 });
  try {
    return await run(runtime);
  } finally {
    await runtime.close();
  }
}

async function runMcp(): Promise<void> {
  const runtime = await startMcpRuntime();
  const handle = serveStdio(() => createMcpServer(runtime));
  console.error("multi-platform-connect MCP server running on stdio");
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
    config.deviceName = values.name;
    await saveConfig(config);
  }
  const runtime = await startPeer({
    host: values.host,
    port: values.port ? Number(values.port) : config.agentPort,
    deviceName: config.deviceName,
  });
  console.error(`token: ${runtime.config.token}`);
  console.error(`lan: http://${preferredLanAddress()}:${runtime.localPort}`);
  console.error("This peer can control other devices and can be controlled by them.");
  console.error("Keep this process running so other peers can reach this device.");
  onShutdown(() => runtime.close());
}

async function runDevices(): Promise<void> {
  await withControlSession(async (runtime) => {
    process.stdout.write(`${JSON.stringify(runtime.registry.list(), null, 2)}\n`);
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
  await withControlSession(async (runtime) => {
    const device = runtime.registry.resolve(values.device);
    const shot = await runtime.registry.clientFor(device).screenshot();
    const extension = shot.mimeType === "image/jpeg" ? "jpg" : "png";
    const outPath = path.resolve(values.out ?? `mpc-screenshot.${extension}`);
    await writeFile(outPath, Buffer.from(shot.data, "base64"));
    process.stdout.write(
      `${JSON.stringify(
        {
          deviceId: device.id,
          name: device.name,
          platform: device.platform,
          mimeType: shot.mimeType,
          width: shot.width,
          height: shot.height,
          bytes: shot.bytes,
          path: outPath,
        },
        null,
        2,
      )}\n`,
    );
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

  await withControlSession(async (runtime) => {
    const device = runtime.registry.resolve(values.device);
    const result = await runtime.registry.clientFor(device).exec({
      command,
      args,
      cwd: values.cwd,
      timeoutMs: values.timeout ? Number(values.timeout) : undefined,
      shell: commandArgs.length === 0,
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          device: {
            id: device.id,
            name: device.name,
            platform: device.platform,
          },
          result,
        },
        null,
        2,
      )}\n`,
    );
    if (result.exitCode && result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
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
  const config = await loadConfig();
  if (!config.peers.includes(peer)) {
    config.peers.push(peer);
    await saveConfig(config);
  }
  process.stdout.write(`${JSON.stringify(config.peers, null, 2)}\n`);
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
    default:
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
