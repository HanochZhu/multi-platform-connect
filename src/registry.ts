import { AgentClient } from "./client.js";
import type { DeviceDiscovery, DiscoveredEndpoint } from "./discovery.js";
import type { DeviceCapabilities, DeviceRecord } from "./protocol.js";

const UNAVAILABLE_CAPABILITIES: DeviceCapabilities = {
  screenshot: false,
  exec: false,
  shell: false,
  computerUse: false,
  control: false,
};

function fallbackRecord(
  endpoint: DiscoveredEndpoint,
  lastSeenAt: string,
  online: boolean,
  authorized: boolean,
  error: string,
): DeviceRecord {
  return {
    id: endpoint.id ?? `${endpoint.host}:${endpoint.port}`,
    name: endpoint.name ?? endpoint.hostname ?? endpoint.host,
    hostname: endpoint.hostname ?? endpoint.host,
    platform: endpoint.platform ?? "linux",
    osRelease: "",
    arch: endpoint.arch ?? "",
    cpus: 0,
    totalMem: 0,
    freeMem: 0,
    uptimeSec: 0,
    username: "",
    homeDir: "",
    lanAddresses: [],
    capabilities: { ...UNAVAILABLE_CAPABILITIES },
    agentVersion: "",
    port: endpoint.port,
    host: endpoint.host,
    online,
    authorized,
    lastSeenAt,
    source: endpoint.source,
    error,
  };
}

function rank(device: DeviceRecord): number {
  if (device.authorized && device.host === "127.0.0.1") {
    return 3;
  }
  if (device.authorized) {
    return 2;
  }
  if (device.online) {
    return 1;
  }
  return 0;
}

function isUnauthorizedError(message: string): boolean {
  return message.includes("unauthorized") || message.includes("401");
}

export class DeviceRegistry {
  private selectedId?: string;
  private devices = new Map<string, DeviceRecord>();

  constructor(
    private readonly discovery: DeviceDiscovery,
    private readonly token: string,
  ) {}

  getSelectedId(): string | undefined {
    return this.selectedId;
  }

  list(): DeviceRecord[] {
    return [...this.devices.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(deviceId: string): DeviceRecord | undefined {
    return this.devices.get(deviceId);
  }

  select(deviceId: string): DeviceRecord {
    const device = this.devices.get(deviceId);
    if (!device) {
      throw new Error(`Unknown device "${deviceId}". Call list_devices first.`);
    }
    if (!device.online) {
      throw new Error(`Device "${device.name}" is offline.`);
    }
    if (!device.authorized) {
      throw new Error(
        `Device "${device.name}" is reachable but rejected the token. Start its agent with the same MPC token.`,
      );
    }
    this.selectedId = device.id;
    return device;
  }

  resolve(deviceId?: string): DeviceRecord {
    if (deviceId) {
      return this.select(deviceId);
    }
    if (this.selectedId) {
      const selected = this.devices.get(this.selectedId);
      if (selected?.online && selected.authorized) {
        return selected;
      }
    }
    const available = this.list().filter((device) => device.online && device.authorized);
    if (available.length === 1) {
      this.selectedId = available[0].id;
      return available[0];
    }
    if (available.length === 0) {
      throw new Error("No authorized peers are online. Start the peer on the target machine.");
    }
    throw new Error(
      `Multiple devices are available. Call select_device first. Candidates: ${available
        .map((device) => `${device.name} (${device.id}, ${device.platform})`)
        .join("; ")}`,
    );
  }

  clientFor(device: DeviceRecord): AgentClient {
    return new AgentClient(device.host, device.port, this.token);
  }

  async refresh(): Promise<DeviceRecord[]> {
    const endpoints = this.discovery.snapshot();
    const next = new Map<string, DeviceRecord>();

    await Promise.all(
      endpoints.map(async (endpoint) => {
        const record = await this.probe(endpoint);
        if (!record) {
          return;
        }
        const existing = next.get(record.id);
        if (!existing || rank(record) >= rank(existing)) {
          next.set(record.id, record);
        }
      }),
    );

    this.devices = next;
    if (this.selectedId && !this.devices.has(this.selectedId)) {
      this.selectedId = undefined;
    }
    return this.list();
  }

  private async probe(endpoint: DiscoveredEndpoint): Promise<DeviceRecord | undefined> {
    const client = new AgentClient(endpoint.host, endpoint.port, this.token);
    const now = new Date().toISOString();
    const healthy = await client.health();
    if (!healthy) {
      if (endpoint.source === "local" && !endpoint.id) {
        return undefined;
      }
      return fallbackRecord(endpoint, now, false, false, "device did not respond");
    }

    try {
      const info = await client.info();
      return {
        ...info,
        host: endpoint.host,
        port: endpoint.port,
        online: true,
        authorized: true,
        lastSeenAt: now,
        source: endpoint.source,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fallbackRecord(
        endpoint,
        now,
        true,
        false,
        isUnauthorizedError(message) ? "unauthorized" : message,
      );
    }
  }
}
