import { createSocket, type RemoteInfo } from "node:dgram";
import { Bonjour, type Service } from "bonjour-service";
import { parsePeer } from "./net.js";
import {
  BEACON_MAGIC,
  DEFAULT_BEACON_PORT,
  SERVICE_TYPE,
  type BeaconPayload,
  type DevicePlatform,
} from "./protocol.js";

export interface DiscoveredEndpoint {
  id?: string;
  name?: string;
  host: string;
  port: number;
  platform?: DevicePlatform;
  arch?: string;
  hostname?: string;
  source: "mdns" | "beacon" | "peer" | "local";
}

function txtValue(txt: Service["txt"], key: string): string | undefined {
  if (!txt) {
    return undefined;
  }
  const value = (txt as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function serviceHost(service: Service): string | undefined {
  const ipv4 = service.addresses?.find((address) => address.includes("."));
  return ipv4 ?? service.addresses?.[0] ?? service.host ?? service.referer?.address;
}

function endpointKey(host: string, port: number): string {
  return `${host}:${port}`;
}

export class DeviceDiscovery {
  private bonjour?: Bonjour;
  private browserStop?: () => void;
  private beaconSocket?: ReturnType<typeof createSocket>;
  private readonly endpoints = new Map<string, DiscoveredEndpoint>();

  constructor(
    private readonly options: {
      beaconPort?: number;
      peers?: string[];
      localPort?: number;
      lan?: boolean;
    } = {},
  ) {}

  start(): void {
    if (this.options.lan !== false) {
      this.bonjour = new Bonjour();
      const browser = this.bonjour.find({ type: SERVICE_TYPE }, (service) => {
        this.upsertFromService(service);
      });
      browser.on("up", (service) => this.upsertFromService(service));
      browser.on("down", (service) => {
        const host = serviceHost(service);
        if (!host) {
          return;
        }
        this.endpoints.delete(endpointKey(host, service.port));
      });
      this.browserStop = () => browser.stop();

      const beaconPort = this.options.beaconPort ?? DEFAULT_BEACON_PORT;
      const socket = createSocket({ type: "udp4", reuseAddr: true });
      socket.on("message", (message, remote) => this.onBeacon(message, remote));
      socket.bind(beaconPort);
      this.beaconSocket = socket;
    }

    if (this.options.localPort) {
      this.upsert({
        host: "127.0.0.1",
        port: this.options.localPort,
        source: "local",
      });
    }

    for (const peer of this.options.peers ?? []) {
      const parsed = parsePeer(peer);
      this.addPeer(parsed.host, parsed.port);
    }
  }

  addPeer(host: string, port: number): void {
    this.upsert({ host, port, source: "peer" });
  }

  snapshot(): DiscoveredEndpoint[] {
    return [...this.endpoints.values()];
  }

  stop(): void {
    this.browserStop?.();
    this.bonjour?.destroy();
    this.beaconSocket?.close();
    this.endpoints.clear();
  }

  private upsertFromService(service: Service): void {
    const host = serviceHost(service);
    if (!host || !service.port) {
      return;
    }
    this.upsert({
      id: txtValue(service.txt, "id"),
      name: txtValue(service.txt, "name") ?? service.name,
      host,
      port: service.port,
      platform: txtValue(service.txt, "platform") as DevicePlatform | undefined,
      arch: txtValue(service.txt, "arch"),
      hostname: txtValue(service.txt, "hostname"),
      source: "mdns",
    });
  }

  private onBeacon(message: Buffer, remote: RemoteInfo): void {
    try {
      const payload = JSON.parse(message.toString("utf8")) as BeaconPayload;
      if (payload.magic !== BEACON_MAGIC || !payload.port) {
        return;
      }
      this.upsert({
        id: payload.id,
        name: payload.name,
        host: remote.address,
        port: payload.port,
        platform: payload.platform,
        arch: payload.arch,
        hostname: payload.hostname,
        source: "beacon",
      });
    } catch {
      // Ignore unrelated UDP packets on the beacon port.
    }
  }

  private upsert(endpoint: DiscoveredEndpoint): void {
    this.endpoints.set(endpointKey(endpoint.host, endpoint.port), endpoint);
  }
}
