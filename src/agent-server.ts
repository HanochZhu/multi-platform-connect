import { createSocket, type Socket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Bonjour } from "bonjour-service";
import { isAuthorized } from "./auth.js";
import { runCommand } from "./command.js";
import { collectDeviceInfo } from "./device-info.js";
import { getDisplayInfo } from "./display.js";
import { performInput } from "./input.js";
import { preferredLanAddress } from "./net.js";
import {
  BEACON_MAGIC,
  DEFAULT_BEACON_PORT,
  SERVICE_TYPE,
  type AgentOptions,
  type BeaconPayload,
  type ExecRequest,
  type InputRequest,
} from "./protocol.js";
import { captureScreenshot } from "./screenshot.js";

export interface RunningAgent {
  port: number;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function startBeacon(beaconPort: number, payload: BeaconPayload): Socket {
  const socket = createSocket("udp4");
  const sendBeacon = () => {
    const message = Buffer.from(JSON.stringify(payload));
    socket.send(message, beaconPort, "255.255.255.255");
  };
  socket.bind(() => {
    socket.setBroadcast(true);
    sendBeacon();
  });
  const timer = setInterval(sendBeacon, 2_000);
  timer.unref();
  socket.on("close", () => clearInterval(timer));
  return socket;
}

function listen(server: ReturnType<typeof createServer>, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind agent port"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export async function startAgent(options: AgentOptions): Promise<RunningAgent> {
  const host = options.host ?? "0.0.0.0";
  const advertise = options.advertise ?? true;
  const beaconPort = options.beaconPort ?? DEFAULT_BEACON_PORT;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!isAuthorized(req.headers, options.token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port ?? 0;

      if (req.method === "GET" && url.pathname === "/v1/info") {
        sendJson(
          res,
          200,
          collectDeviceInfo({
            deviceId: options.deviceId,
            deviceName: options.deviceName,
            port,
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/screenshot") {
        const shot = await captureScreenshot();
        sendJson(res, 200, shot);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/exec") {
        const body = (await readJson(req)) as ExecRequest;
        const result = await runCommand(body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/display") {
        sendJson(res, 200, await getDisplayInfo());
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/input") {
        const body = (await readJson(req)) as InputRequest;
        sendJson(res, 200, await performInput(body));
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  const port = await listen(server, options.port ?? 0, host);

  let bonjour: Bonjour | undefined;
  let beacon: Socket | undefined;

  if (advertise) {
    const info = collectDeviceInfo({
      deviceId: options.deviceId,
      deviceName: options.deviceName,
      port,
    });
    bonjour = new Bonjour();
    bonjour.publish({
      name: `${options.deviceName}-${options.deviceId.slice(0, 8)}`,
      type: SERVICE_TYPE,
      port,
      txt: {
        id: options.deviceId,
        name: options.deviceName,
        platform: info.platform,
        arch: info.arch,
        hostname: info.hostname,
        version: info.agentVersion,
      },
    });

    beacon = startBeacon(beaconPort, {
      magic: BEACON_MAGIC,
      id: options.deviceId,
      name: options.deviceName,
      port,
      platform: info.platform,
      arch: info.arch,
      hostname: info.hostname,
    });
  }

  console.error(
    `peer listening on ${preferredLanAddress()}:${port} (${options.deviceName}); can control others and be controlled`,
  );

  return {
    port,
    close: async () => {
      beacon?.close();
      bonjour?.unpublishAll();
      bonjour?.destroy();
      await closeServer(server);
    },
  };
}
