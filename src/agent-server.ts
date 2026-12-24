import { createSocket, type Socket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Bonjour } from "bonjour-service";
import { isAuthorized } from "./auth.js";
import { runCommand } from "./command.js";
import {
  ControlSessionError,
  ControlSessionStore,
  SerialQueue,
  missingSessionError,
  readSessionId,
  unknownSessionError,
} from "./control-session.js";
import { collectDeviceInfo } from "./device-info.js";
import { getDisplayInfo } from "./display.js";
import { performInput } from "./input.js";
import { preferredLanAddress } from "./net.js";
import {
  createPendingPair,
  isPendingFresh,
  isPrivateAddress,
  memoryPairingStore,
  memoryPendingStore,
  normalizeAddress,
  promptFirstConnection,
  type PairingNotifier,
  type PairingPeer,
  type PairingStore,
  type PendingPairStore,
} from "./pairing.js";
import {
  BEACON_MAGIC,
  DEFAULT_BEACON_PORT,
  SERVICE_TYPE,
  type AccessMode,
  type AgentOptions,
  type BeaconPayload,
  type CreateControlSessionRequest,
  type CreateControlSessionResult,
  type EndControlSessionResult,
  type ExecRequest,
  type InputRequest,
  type ListControlSessionsResult,
  type PairPendingResult,
  type PairRequest,
  type PairResult,
  type PendingPair,
} from "./protocol.js";
import { captureScreenshot } from "./screenshot.js";

export interface StartAgentOptions extends AgentOptions {
  pairingStore?: PairingStore;
  pendingStore?: PendingPairStore;
  accessMode?: AccessMode;
  getAccessMode?: () => Promise<AccessMode> | AccessMode;
  onFirstPair?: PairingNotifier;
}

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

function readCreateControlRequest(body: unknown): CreateControlSessionRequest {
  if (!body || typeof body !== "object") {
    return {};
  }
  const value = body as Partial<CreateControlSessionRequest>;
  return {
    controllerId: typeof value.controllerId === "string" ? value.controllerId.trim() : undefined,
    controllerName:
      typeof value.controllerName === "string" ? value.controllerName.trim() : undefined,
  };
}

function requireSession(
  sessions: ControlSessionStore,
  req: IncomingMessage,
  body?: unknown,
): void {
  const sessionId = readSessionId(req.headers, body);
  if (!sessionId) {
    throw missingSessionError();
  }
  sessions.require(sessionId);
}

function readPairRequest(body: unknown): PairRequest {
  const value = body as Partial<PairRequest>;
  const deviceId = typeof value.deviceId === "string" ? value.deviceId.trim() : "";
  const deviceName = typeof value.deviceName === "string" ? value.deviceName.trim() : "";
  if (!deviceId || !deviceName) {
    throw new Error("deviceId and deviceName are required");
  }
  return { deviceId, deviceName };
}

function pairSuccess(options: StartAgentOptions): PairResult {
  return {
    ok: true,
    token: options.token,
    deviceId: options.deviceId,
    deviceName: options.deviceName,
  };
}

function pairPending(options: StartAgentOptions, code: string): PairPendingResult {
  return {
    ok: false,
    pending: true,
    error: "pairing confirmation required",
    code,
    deviceId: options.deviceId,
    deviceName: options.deviceName,
  };
}

async function resolveAccessMode(options: StartAgentOptions): Promise<AccessMode> {
  if (options.getAccessMode) {
    return options.getAccessMode();
  }
  return options.accessMode ?? "all";
}

function incomingPeer(request: PairRequest, address: string | undefined, code?: string): PairingPeer {
  return {
    id: request.deviceId,
    name: request.deviceName,
    address,
    code,
    role: "incoming",
  };
}

async function pendingPairFor(
  request: PairRequest,
  address: string | undefined,
  pendingStore: PendingPairStore,
  onFirstPair: PairingNotifier,
): Promise<PendingPair> {
  const existing = await pendingStore.getByDevice(request.deviceId);
  if (existing && isPendingFresh(existing)) {
    return existing;
  }
  const pending = createPendingPair(request, address);
  await pendingStore.upsert(pending);
  await onFirstPair(incomingPeer(request, address, pending.code));
  return pending;
}

async function handlePair(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartAgentOptions,
  pairingStore: PairingStore,
  pendingStore: PendingPairStore,
  onFirstPair: PairingNotifier,
): Promise<void> {
  const remoteAddress = req.socket.remoteAddress;
  if (!isPrivateAddress(remoteAddress)) {
    sendJson(res, 403, { error: "pairing is limited to the local network" });
    return;
  }

  const pairRequest = readPairRequest(await readJson(req));
  const address = normalizeAddress(remoteAddress);
  if (pairRequest.deviceId === options.deviceId) {
    sendJson(res, 200, pairSuccess(options));
    return;
  }
  if (await pairingStore.isPaired(pairRequest.deviceId)) {
    sendJson(res, 200, pairSuccess(options));
    return;
  }

  if ((await resolveAccessMode(options)) === "all") {
    await pairingStore.remember(pairRequest.deviceId);
    await onFirstPair(incomingPeer(pairRequest, address));
    sendJson(res, 200, pairSuccess(options));
    return;
  }

  const pending = await pendingPairFor(pairRequest, address, pendingStore, onFirstPair);
  sendJson(res, 403, pairPending(options, pending.code));
}

export async function startAgent(options: StartAgentOptions): Promise<RunningAgent> {
  const host = options.host ?? "0.0.0.0";
  const advertise = options.advertise ?? true;
  const beaconPort = options.beaconPort ?? DEFAULT_BEACON_PORT;
  const pairingStore = options.pairingStore ?? memoryPairingStore();
  const pendingStore = options.pendingStore ?? memoryPendingStore();
  const onFirstPair = options.onFirstPair ?? ((peer) => promptFirstConnection(peer));
  const sessions = new ControlSessionStore(options.deviceId);
  const inputQueue = new SerialQueue();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/pair") {
        await handlePair(req, res, options, pairingStore, pendingStore, onFirstPair);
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

      if (req.method === "POST" && url.pathname === "/v1/control/sessions") {
        const request = readCreateControlRequest(await readJson(req));
        const created = sessions.create({
          id: request.controllerId,
          name: request.controllerName,
        });
        const result: CreateControlSessionResult = {
          ok: true,
          sessionId: created.sessionId,
          deviceId: options.deviceId,
          deviceName: options.deviceName,
          createdAt: created.createdAt,
        };
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/control/sessions") {
        const result: ListControlSessionsResult = { sessions: sessions.list() };
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/control/end") {
        const body = (await readJson(req)) as { sessionId?: string };
        const sessionId = readSessionId(req.headers, body);
        if (!sessionId) {
          throw missingSessionError();
        }
        if (!sessions.end(sessionId)) {
          throw unknownSessionError(sessionId);
        }
        const result: EndControlSessionResult = { ok: true, sessionId };
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/screenshot") {
        requireSession(sessions, req);
        const shot = await captureScreenshot();
        sendJson(res, 200, shot);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/exec") {
        const body = (await readJson(req)) as ExecRequest;
        requireSession(sessions, req, body);
        const result = await runCommand(body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/display") {
        requireSession(sessions, req);
        sendJson(res, 200, await getDisplayInfo());
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/input") {
        const body = (await readJson(req)) as InputRequest;
        requireSession(sessions, req, body);
        sendJson(res, 200, await inputQueue.run(() => performInput(body)));
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof ControlSessionError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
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
