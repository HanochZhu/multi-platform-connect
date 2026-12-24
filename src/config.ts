import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT_PORT } from "./protocol.js";

export interface AppConfig {
  token: string;
  deviceId: string;
  deviceName: string;
  agentPort: number;
  peers: string[];
}

const CONFIG_DIR = path.join(os.homedir(), ".multi-platform-connect");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

function emptyConfig(): AppConfig {
  return {
    token: randomBytes(24).toString("hex"),
    deviceId: randomUUID(),
    deviceName: os.hostname(),
    agentPort: DEFAULT_AGENT_PORT,
    peers: [],
  };
}

function parsePeerList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function applyEnvOverrides(config: AppConfig): AppConfig {
  return {
    ...config,
    token: process.env.MPC_TOKEN?.trim() || config.token,
    deviceName: process.env.MPC_DEVICE_NAME?.trim() || config.deviceName,
    agentPort: process.env.MPC_AGENT_PORT
      ? Number(process.env.MPC_AGENT_PORT)
      : config.agentPort,
    peers: process.env.MPC_PEERS ? parsePeerList(process.env.MPC_PEERS) : config.peers,
  };
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function loadConfig(): Promise<AppConfig> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    const fallback = emptyConfig();
    const config: AppConfig = {
      token: parsed.token || fallback.token,
      deviceId: parsed.deviceId || fallback.deviceId,
      deviceName: parsed.deviceName || fallback.deviceName,
      agentPort: parsed.agentPort || DEFAULT_AGENT_PORT,
      peers: Array.isArray(parsed.peers) ? parsed.peers.filter(Boolean) : [],
    };
    if (
      config.token !== parsed.token ||
      config.deviceId !== parsed.deviceId ||
      config.deviceName !== parsed.deviceName
    ) {
      await saveConfig(config);
    }
    return applyEnvOverrides(config);
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }
    const created = emptyConfig();
    await saveConfig(created);
    return applyEnvOverrides(created);
  }
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
