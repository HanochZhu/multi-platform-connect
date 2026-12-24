#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { startAgent } from "./agent-server.js";
import { loadConfig, saveConfig } from "./config.js";
import { DeviceDiscovery } from "./discovery.js";
import { createMcpServer, startMcpRuntime } from "./mcp-server.js";
import { preferredLanAddress } from "./net.js";
import { DeviceRegistry } from "./registry.js";

function printHelp(): void {
  console.error(`multi-platform-connect

Usage:
  mpc mcp                         Start the MCP server over stdio
  mpc agent [--port 17890]        Start a LAN device agent
  mpc devices                     List discovered LAN devices
  mpc token                       Print the shared LAN token
  mpc peer add <host:port>        Remember a device that mDNS cannot find

Environment:
  MPC_TOKEN          Override the shared token
  MPC_AGENT_PORT     Override the agent port
  MPC_DEVICE_NAME    Override the advertised device name
  MPC_PEERS          Comma-separated host:port list
  MPC_NO_LOCAL_AGENT Set to 1 to skip auto-starting the local agent in MCP mode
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
  const agent = await startAgent({
    host: values.host,
    port: values.port ? Number(values.port) : config.agentPort,
    token: config.token,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
  });
  console.error(`token: ${config.token}`);
  console.error(`lan: http://${preferredLanAddress()}:${agent.port}`);
  console.error("Keep this process running so the MCP server can reach this device.");
  onShutdown(() => agent.close());
}

async function runDevices(): Promise<void> {
  const config = await loadConfig();
  const discovery = new DeviceDiscovery({
    peers: config.peers,
    localPort: config.agentPort,
  });
  discovery.start();
  await delay(1_500);
  const registry = new DeviceRegistry(discovery, config.token);
  const devices = await registry.refresh();
  discovery.stop();
  process.stdout.write(`${JSON.stringify(devices, null, 2)}\n`);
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
