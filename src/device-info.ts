import os from "node:os";
import { agentDesktopAvailable } from "./agent-desktop.js";
import { computerUseSupported } from "./display.js";
import { listLanAddresses } from "./net.js";
import { AGENT_VERSION, type DeviceInfo } from "./protocol.js";
import { screenshotSupported } from "./screenshot.js";

export function collectDeviceInfo(options: {
  deviceId: string;
  deviceName: string;
  port: number;
}): DeviceInfo {
  return {
    id: options.deviceId,
    name: options.deviceName,
    hostname: os.hostname(),
    platform: os.platform(),
    osRelease: os.release(),
    arch: os.arch(),
    cpus: os.cpus().length,
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
    uptimeSec: Math.round(os.uptime()),
    username: os.userInfo().username,
    homeDir: os.homedir(),
    lanAddresses: listLanAddresses(),
    capabilities: {
      screenshot: screenshotSupported(),
      exec: true,
      shell: true,
      computerUse: computerUseSupported(),
      desktopInspect: agentDesktopAvailable(),
      control: true,
      jobs: true,
      files: true,
      processes: true,
      workspace: true,
    },
    agentVersion: AGENT_VERSION,
    port: options.port,
  };
}
