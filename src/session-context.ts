import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecRequest, ShellContext } from "./protocol.js";

interface SessionState {
  cwd: string;
  env: Record<string, string>;
  updatedAt: string;
}

function now(): string {
  return new Date().toISOString();
}

function parseCd(command: string): string | undefined {
  const trimmed = command.trim();
  if (trimmed === "cd") {
    return os.homedir();
  }
  const match = trimmed.match(/^cd\s+(?:--\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/);
  if (!match) {
    return undefined;
  }
  return match[1] ?? match[2] ?? match[3];
}

function parseExport(command: string): { key: string; value: string } | undefined {
  const match = command
    .trim()
    .match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|(\S+))\s*$/);
  if (!match?.[1]) {
    return undefined;
  }
  return { key: match[1], value: match[2] ?? match[3] ?? match[4] ?? "" };
}

export class SessionContextStore {
  private readonly sessions = new Map<string, SessionState>();

  ensure(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return existing;
    }
    const created: SessionState = {
      cwd: os.homedir() || process.cwd(),
      env: {},
      updatedAt: now(),
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  get(sessionId: string): ShellContext {
    const state = this.ensure(sessionId);
    return {
      sessionId,
      cwd: state.cwd,
      env: { ...state.env },
      updatedAt: state.updatedAt,
    };
  }

  async cd(sessionId: string, targetPath: string): Promise<ShellContext> {
    const state = this.ensure(sessionId);
    const resolved = path.resolve(state.cwd, targetPath.trim() || os.homedir());
    const stats = await stat(resolved);
    if (!stats.isDirectory()) {
      throw new Error(`path is not a directory: ${resolved}`);
    }
    state.cwd = resolved;
    state.updatedAt = now();
    return this.get(sessionId);
  }

  setEnv(
    sessionId: string,
    env: Record<string, string> = {},
    unset: string[] = [],
  ): ShellContext {
    const state = this.ensure(sessionId);
    for (const key of unset) {
      delete state.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
      state.env[key] = value;
    }
    state.updatedAt = now();
    return this.get(sessionId);
  }

  apply(sessionId: string, request: ExecRequest): ExecRequest {
    const state = this.ensure(sessionId);
    return {
      ...request,
      cwd: request.cwd?.trim() || state.cwd,
      env: { ...state.env, ...request.env },
    };
  }

  async applyBuiltins(sessionId: string, request: ExecRequest): Promise<ShellContext | undefined> {
    if (request.shell === false && request.args?.length) {
      return undefined;
    }
    const command = request.command?.trim() ?? "";
    const cdTarget = parseCd(command);
    if (cdTarget !== undefined) {
      return this.cd(sessionId, cdTarget);
    }
    const exported = parseExport(command);
    if (!exported) {
      return undefined;
    }
    this.setEnv(sessionId, { [exported.key]: exported.value });
    return this.get(sessionId);
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
