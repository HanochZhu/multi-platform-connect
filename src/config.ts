import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT_PORT, type AccessMode, type PendingPair } from "./protocol.js";

export interface AppConfig {
  token: string;
  deviceId: string;
  deviceName: string;
  agentPort: number;
  peers: string[];
  pairedPeers: string[];
  peerTokens: Record<string, string>;
  accessMode: AccessMode;
  pendingPairs: PendingPair[];
}

const CONFIG_DIR = path.join(os.homedir(), ".multi-platform-connect");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const PAIRING_CODE_PATTERN = /^\d{6}$/;

export function dataDir(): string {
  return process.env.MPC_DATA_DIR?.trim() || CONFIG_DIR;
}

function emptyConfig(): AppConfig {
  return {
    token: randomBytes(24).toString("hex"),
    deviceId: randomUUID(),
    deviceName: os.hostname(),
    agentPort: DEFAULT_AGENT_PORT,
    peers: [],
    pairedPeers: [],
    peerTokens: {},
    accessMode: "all",
    pendingPairs: [],
  };
}

function parseAccessMode(value: unknown): AccessMode {
  return value === "whitelist" ? "whitelist" : "all";
}

function parsePendingPair(value: unknown): PendingPair | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const entry = value as Partial<PendingPair>;
  if (
    typeof entry.deviceId !== "string" ||
    !entry.deviceId ||
    typeof entry.deviceName !== "string" ||
    typeof entry.code !== "string" ||
    !PAIRING_CODE_PATTERN.test(entry.code) ||
    typeof entry.createdAt !== "string"
  ) {
    return undefined;
  }
  return {
    deviceId: entry.deviceId,
    deviceName: entry.deviceName,
    address: typeof entry.address === "string" ? entry.address : undefined,
    code: entry.code,
    createdAt: entry.createdAt,
  };
}

function parsePendingPairs(value: unknown): PendingPair[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const pending = parsePendingPair(item);
    return pending ? [pending] : [];
  });
}

function parseStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => Boolean(item));
}

function parsePeerTokens(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const tokens: Record<string, string> = {};
  for (const [deviceId, token] of Object.entries(value as Record<string, unknown>)) {
    if (deviceId && typeof token === "string" && token) {
      tokens[deviceId] = token;
    }
  }
  return tokens;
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

export async function loadStoredConfig(): Promise<AppConfig> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    const fallback = emptyConfig();
    const config: AppConfig = {
      token: parsed.token || fallback.token,
      deviceId: parsed.deviceId || fallback.deviceId,
      deviceName: parsed.deviceName || fallback.deviceName,
      agentPort: parsed.agentPort || DEFAULT_AGENT_PORT,
      peers: parseStringList(parsed.peers),
      pairedPeers: parseStringList(parsed.pairedPeers),
      peerTokens: parsePeerTokens(parsed.peerTokens),
      accessMode: parseAccessMode(parsed.accessMode),
      pendingPairs: parsePendingPairs(parsed.pendingPairs),
    };
    if (
      config.token !== parsed.token ||
      config.deviceId !== parsed.deviceId ||
      config.deviceName !== parsed.deviceName
    ) {
      await saveConfig(config);
    }
    return config;
  } catch (error) {
    if (!isMissingFile(error)) {
      throw error;
    }
    const created = emptyConfig();
    await saveConfig(created);
    return created;
  }
}

export async function loadConfig(): Promise<AppConfig> {
  return applyEnvOverrides(await loadStoredConfig());
}

export async function saveConfig(config: AppConfig): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
