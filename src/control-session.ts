import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { ControlSession } from "./protocol.js";

export const CONTROL_SESSION_HEADER = "x-mpc-session";
export const CONTROL_SESSION_TTL_MS = 30 * 60_000;

export class ControlSessionError extends Error {
  readonly status: number;

  constructor(message: string, status = 404) {
    super(message);
    this.name = "ControlSessionError";
    this.status = status;
  }
}

function controllerLabel(session: ControlSession): string {
  return session.controllerName || session.controllerId || "another controller";
}

export class ControlSessionBusyError extends ControlSessionError {
  constructor(session: ControlSession) {
    super(`Device is already controlled by ${controllerLabel(session)}`, 409);
    this.name = "ControlSessionBusyError";
  }
}

export class InputBusyError extends ControlSessionError {
  constructor(session: ControlSession) {
    super(`Keyboard and mouse are held by ${controllerLabel(session)} (${session.sessionId})`, 409);
    this.name = "InputBusyError";
  }
}

export function missingSessionError(): ControlSessionError {
  return new ControlSessionError("sessionId is required", 400);
}

export function unknownSessionError(sessionId: string): ControlSessionError {
  return new ControlSessionError(`Unknown or expired control session "${sessionId}"`);
}

export interface ControlSessionController {
  id?: string;
  name?: string;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function readSessionId(
  headers: IncomingHttpHeaders,
  body?: unknown,
  querySessionId?: string | null,
): string | undefined {
  const fromHeader = trimmedString(firstHeader(headers[CONTROL_SESSION_HEADER]));
  if (fromHeader) {
    return fromHeader;
  }
  if (body && typeof body === "object") {
    const fromBody = trimmedString((body as { sessionId?: unknown }).sessionId);
    if (fromBody) {
      return fromBody;
    }
  }
  return trimmedString(querySessionId);
}

export class ControlSessionStore {
  private readonly sessions = new Map<string, ControlSession>();
  private inputSessionId: string | null = null;
  private expiredIds: string[] = [];

  constructor(
    private readonly deviceId: string,
    private readonly ttlMs = CONTROL_SESSION_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  create(controller: ControlSessionController = {}): ControlSession {
    this.expire();
    const timestamp = this.timestamp();
    const session: ControlSession = {
      sessionId: randomUUID(),
      deviceId: this.deviceId,
      controllerId: controller.id,
      controllerName: controller.name,
      createdAt: timestamp,
      lastActiveAt: timestamp,
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  get(sessionId: string): ControlSession | undefined {
    this.expire();
    return this.sessions.get(sessionId);
  }

  require(sessionId: string): ControlSession {
    this.expire();
    return this.touch(sessionId);
  }

  end(sessionId: string): boolean {
    this.expire();
    if (this.inputSessionId === sessionId) {
      this.inputSessionId = null;
    }
    return this.sessions.delete(sessionId);
  }

  list(): ControlSession[] {
    this.expire();
    return [...this.sessions.values()]
      .map((session) => ({
        ...session,
        inputHolder: session.sessionId === this.inputSessionId,
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  takeExpired(): string[] {
    this.expire();
    const expired = this.expiredIds;
    this.expiredIds = [];
    return expired;
  }

  inputHolder(): string | null {
    this.expire();
    return this.inputSessionId;
  }

  claimInput(sessionId: string): ControlSession {
    const session = this.require(sessionId);
    const holderId = this.inputSessionId;
    if (holderId && holderId !== sessionId) {
      const holder = this.sessions.get(holderId);
      if (holder) {
        throw new InputBusyError(holder);
      }
    }
    this.inputSessionId = sessionId;
    return session;
  }

  private touch(sessionId: string): ControlSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw unknownSessionError(sessionId);
    }
    session.lastActiveAt = this.timestamp();
    return session;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private expire(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [sessionId, session] of this.sessions) {
      if (Date.parse(session.lastActiveAt) < cutoff) {
        this.sessions.delete(sessionId);
        this.expiredIds.push(sessionId);
        if (this.inputSessionId === sessionId) {
          this.inputSessionId = null;
        }
      }
    }
  }
}

export interface ControlConversation {
  sessionId: string;
  deviceId: string;
  createdAt: string;
}

export class ControlConversationStore {
  private readonly conversations = new Map<string, ControlConversation>();

  remember(session: ControlConversation): void {
    this.conversations.set(session.sessionId, session);
  }

  require(sessionId: string): ControlConversation {
    const session = this.conversations.get(sessionId);
    if (!session) {
      throw new Error(`Unknown control session "${sessionId}". Pass deviceId, or call select_device first.`);
    }
    return session;
  }

  findByDeviceId(deviceId: string): ControlConversation | undefined {
    return this.list()
      .filter((session) => session.deviceId === deviceId)
      .at(-1);
  }

  forget(sessionId: string): void {
    this.conversations.delete(sessionId);
  }

  forgetDevice(deviceId: string): void {
    for (const [sessionId, session] of this.conversations) {
      if (session.deviceId === deviceId) {
        this.conversations.delete(sessionId);
      }
    }
  }

  list(): ControlConversation[] {
    return [...this.conversations.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

export class SerialQueue {
  private chain = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
