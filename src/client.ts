import { deviceUrl } from "./net.js";
import type {
  DeviceInfo,
  DisplayInfo,
  ExecRequest,
  ExecResult,
  InputRequest,
  InputResult,
  PairPendingResult,
  PairResult,
  ScreenshotResult,
} from "./protocol.js";

export class PairingPendingError extends Error {
  readonly code: string;
  readonly deviceId: string;
  readonly deviceName: string;

  constructor(pending: PairPendingResult) {
    super(`pairing confirmation required: ${pending.code}`);
    this.name = "PairingPendingError";
    this.code = pending.code;
    this.deviceId = pending.deviceId;
    this.deviceName = pending.deviceName;
  }
}

export interface ClientIdentity {
  deviceId: string;
  deviceName: string;
}

function isPairPendingResult(payload: unknown): payload is PairPendingResult {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const value = payload as Partial<PairPendingResult>;
  return value.pending === true && typeof value.code === "string" && Boolean(value.code);
}

interface RequestOptions {
  method: string;
  timeoutMs: number;
  auth: boolean;
  body?: unknown;
}

export class AgentClient {
  constructor(
    private readonly host: string,
    private readonly port: number,
    private token: string,
    private readonly identity?: ClientIdentity,
  ) {}

  async health(timeoutMs = 1_500): Promise<boolean> {
    try {
      const response = await this.request("/health", {
        method: "GET",
        timeoutMs,
        auth: false,
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async pair(timeoutMs = 5_000): Promise<PairResult> {
    if (!this.identity) {
      throw new Error("Cannot pair without a local device identity");
    }
    const response = await this.request("/v1/pair", {
      method: "POST",
      timeoutMs,
      auth: false,
      body: {
        deviceId: this.identity.deviceId,
        deviceName: this.identity.deviceName,
      },
    });
    const payload = (await response.json()) as (PairResult | PairPendingResult) & {
      error?: string;
    };
    if (isPairPendingResult(payload)) {
      throw new PairingPendingError(payload);
    }
    if (!response.ok) {
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    this.token = payload.token;
    return payload;
  }

  async info(timeoutMs = 3_000): Promise<DeviceInfo> {
    return this.json<DeviceInfo>("/v1/info", { method: "GET", timeoutMs, auth: true });
  }

  async screenshot(timeoutMs = 20_000): Promise<ScreenshotResult> {
    return this.json<ScreenshotResult>("/v1/screenshot", {
      method: "POST",
      timeoutMs,
      auth: true,
    });
  }

  async exec(request: ExecRequest, timeoutMs?: number): Promise<ExecResult> {
    const wait = timeoutMs ?? (request.timeoutMs ?? 60_000) + 5_000;
    return this.json<ExecResult>("/v1/exec", {
      method: "POST",
      timeoutMs: wait,
      auth: true,
      body: request,
    });
  }

  async display(timeoutMs = 5_000): Promise<DisplayInfo> {
    return this.json<DisplayInfo>("/v1/display", {
      method: "GET",
      timeoutMs,
      auth: true,
    });
  }

  async input(request: InputRequest, timeoutMs = 15_000): Promise<InputResult> {
    return this.json<InputResult>("/v1/input", {
      method: "POST",
      timeoutMs,
      auth: true,
      body: request,
    });
  }

  private async json<T>(pathname: string, options: RequestOptions): Promise<T> {
    const response = await this.request(pathname, options);
    const payload = (await response.json()) as T & { error?: string };
    if (!response.ok) {
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
    return payload;
  }

  private async request(pathname: string, options: RequestOptions): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      return await fetch(deviceUrl(this.host, this.port, pathname), {
        method: options.method,
        headers: {
          ...(options.auth ? { authorization: `Bearer ${this.token}` } : {}),
          ...(options.body ? { "content-type": "application/json" } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
