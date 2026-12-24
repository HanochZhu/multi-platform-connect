import os from "node:os";
import type { LanAddress } from "./protocol.js";

function addressFamily(family: string | number): "IPv4" | "IPv6" {
  const value = String(family);
  return value === "IPv6" || value === "6" ? "IPv6" : "IPv4";
}

export function listLanAddresses(): LanAddress[] {
  const result: LanAddress[] = [];
  for (const [iface, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) {
        continue;
      }
      const family = addressFamily(entry.family);
      if (family === "IPv6" && entry.address.startsWith("fe80:")) {
        continue;
      }
      result.push({ iface, address: entry.address, family });
    }
  }
  return result;
}

export function preferredLanAddress(): string {
  const addresses = listLanAddresses();
  return (
    addresses.find((item) => item.family === "IPv4")?.address ??
    addresses[0]?.address ??
    "127.0.0.1"
  );
}

export function parsePeer(peer: string): { host: string; port: number } {
  const trimmed = peer.trim();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return {
      host: trimmed.slice(1, end),
      port: Number(trimmed.slice(end + 2)),
    };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon === -1) {
    throw new Error(`Invalid peer "${peer}", expected host:port`);
  }
  return {
    host: trimmed.slice(0, lastColon),
    port: Number(trimmed.slice(lastColon + 1)),
  };
}

export function deviceUrl(host: string, port: number, pathname: string): string {
  const wrapped = host.includes(":") ? `[${host}]` : host;
  return `http://${wrapped}:${port}${pathname}`;
}
