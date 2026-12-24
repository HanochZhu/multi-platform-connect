import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";

function send(child: ReturnType<typeof spawn>, message: unknown): void {
  child.stdin?.write(`${JSON.stringify(message)}\n`);
}

function waitForId(
  getStdout: () => string,
  id: number,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      for (const line of getStdout().split("\n").filter(Boolean)) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id === id) {
            clearInterval(timer);
            resolve(parsed);
            return;
          }
        } catch {
          // Keep waiting for a complete JSON-RPC line.
        }
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for MCP response ${id}`));
      }
    }, 40);
  });
}

function toolNames(listed: Record<string, unknown>): string[] {
  const tools = (listed.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? [];
  return tools.map((tool) => tool.name);
}

function firstText(response: Record<string, unknown>): string | undefined {
  const content = (response.result as { content?: Array<{ text?: string }> } | undefined)?.content;
  return content?.[0]?.text;
}

function isToolError(response: Record<string, unknown>): boolean {
  return (response.result as { isError?: boolean } | undefined)?.isError === true;
}

function parseToolJson<T>(response: Record<string, unknown>): T {
  return JSON.parse(firstText(response) ?? "{}") as T;
}

function spawnMcp(port: string): {
  child: ReturnType<typeof spawn>;
  getStdout: () => string;
} {
  const child = spawn(process.execPath, ["bin/mpc.js", "mcp"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MPC_AGENT_PORT: port, MPC_NO_AUTO_UPDATE: "1" },
  });
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  return { child, getStdout: () => stdout };
}

async function initializeMcp(
  child: ReturnType<typeof spawn>,
  getStdout: () => string,
): Promise<Record<string, unknown>> {
  send(child, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.1" },
    },
  });
  const initialized = await waitForId(getStdout, 1);
  send(child, { jsonrpc: "2.0", method: "notifications/initialized" });
  return initialized;
}

async function listTools(
  child: ReturnType<typeof spawn>,
  getStdout: () => string,
): Promise<Record<string, unknown>> {
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  return waitForId(getStdout, 2);
}

async function localDevice(
  child: ReturnType<typeof spawn>,
  getStdout: () => string,
): Promise<{ id: string }> {
  const devices = await callTool(child, getStdout, 3, "list_devices", { refresh: true });
  const payload = parseToolJson<{
    count?: number;
    devices: Array<{ id: string; authorized: boolean; source?: string }>;
  }>(devices);
  const local = payload.devices.find((device) => device.authorized && device.source === "local");
  assert.ok(local);
  return local;
}

async function callTool(
  child: ReturnType<typeof spawn>,
  getStdout: () => string,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  send(child, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return waitForId(getStdout, id, timeoutMs);
}

describe("mcp stdio", () => {
  it("lists tools and returns devices over MCP", async () => {
    const { child, getStdout } = spawnMcp("17992");

    try {
      const initialized = await initializeMcp(child, getStdout);
      const serverName = (initialized.result as { serverInfo?: { name?: string } } | undefined)
        ?.serverInfo?.name;
      assert.equal(serverName, "mpc");

      const listed = await listTools(child, getStdout);
      assert.deepEqual(toolNames(listed), [
        "list_devices",
        "get_device",
        "create_control",
        "select_device",
        "get_selected_device",
        "list_controls",
        "end_control",
        "screenshot",
        "run_command",
        "start_command",
        "get_job",
        "list_jobs",
        "job_logs",
        "wait_job",
        "stop_job",
        "read_file",
        "list_dir",
        "upload_file",
        "download_file",
        "list_processes",
        "kill_process",
        "computer_observe",
        "computer_move",
        "computer_click",
        "computer_drag",
        "computer_scroll",
        "computer_type",
        "computer_key",
      ]);

      const devices = await callTool(child, getStdout, 3, "list_devices", { refresh: true });
      const text = firstText(devices);
      assert.ok(text);
      const payload = JSON.parse(text) as {
        count: number;
        devices: Array<{ id: string; authorized: boolean; source?: string }>;
      };
      assert.ok(payload.count >= 1);
      const local = payload.devices.find((device) => device.authorized && device.source === "local");
      assert.ok(local);

      const firstControl = await callTool(child, getStdout, 4, "create_control", {
        deviceId: local.id,
      });
      const firstSession = parseToolJson<{ sessionId?: string }>(firstControl);
      assert.ok(firstSession.sessionId);

      const secondControl = await callTool(child, getStdout, 5, "create_control", {
        deviceId: local.id,
      });
      assert.equal(isToolError(secondControl), false);
      const reusedSession = parseToolJson<{ sessionId?: string }>(secondControl);
      assert.equal(reusedSession.sessionId, firstSession.sessionId);

      const firstCommand = await callTool(child, getStdout, 6, "run_command", {
        sessionId: firstSession.sessionId,
        command: process.execPath,
        args: ["-e", "process.stdout.write('session-a')"],
        shell: false,
      });
      type CommandPayload = {
        sessionId?: string;
        result?: { stdout?: string };
      };
      const firstResult = parseToolJson<CommandPayload>(firstCommand);
      assert.equal(firstResult.sessionId, firstSession.sessionId);
      assert.equal(firstResult.result?.stdout, "session-a");

      const secondCommand = await callTool(child, getStdout, 7, "run_command", {
        sessionId: firstSession.sessionId,
        command: process.execPath,
        args: ["-e", "process.stdout.write('session-b')"],
        shell: false,
      });
      const secondResult = parseToolJson<CommandPayload>(secondCommand);
      assert.equal(secondResult.sessionId, firstSession.sessionId);
      assert.equal(secondResult.result?.stdout, "session-b");

      const missing = await callTool(child, getStdout, 8, "run_command", {
        sessionId: "missing-session",
        command: process.execPath,
        args: ["-e", "process.stdout.write('nope')"],
        shell: false,
      });
      assert.equal(isToolError(missing), true);
    } finally {
      child.kill("SIGTERM");
    }
  });

  it("runs commands from deviceId alone and reuses the MCP control session", async () => {
    const { child, getStdout } = spawnMcp("17993");

    try {
      await initializeMcp(child, getStdout);
      const listed = await listTools(child, getStdout);
      const names = toolNames(listed);
      for (const name of ["create_control", "start_command", "get_job", "job_logs", "run_command"]) {
        assert.equal(names.includes(name), true, `expected MCP tool ${name}`);
      }

      const runSchema = (
        (listed.result as { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }> })
          .tools ?? []
      ).find((tool) => tool.name === "run_command");
      assert.ok(runSchema?.inputSchema?.properties?.deviceId);
      assert.equal(runSchema?.inputSchema?.required?.includes("sessionId") ?? false, false);

      const local = await localDevice(child, getStdout);

      const firstCommand = await callTool(child, getStdout, 4, "run_command", {
        deviceId: local.id,
        command: process.execPath,
        args: ["-e", "process.stdout.write('device-only-a')"],
        shell: false,
      });
      assert.equal(isToolError(firstCommand), false, firstText(firstCommand));
      type CommandPayload = {
        sessionId?: string;
        result?: { stdout?: string };
      };
      const firstResult = parseToolJson<CommandPayload>(firstCommand);
      assert.ok(firstResult.sessionId);
      assert.equal(firstResult.result?.stdout, "device-only-a");

      const secondCommand = await callTool(child, getStdout, 5, "run_command", {
        deviceId: local.id,
        command: process.execPath,
        args: ["-e", "process.stdout.write('device-only-b')"],
        shell: false,
      });
      const secondResult = parseToolJson<CommandPayload>(secondCommand);
      assert.equal(secondResult.sessionId, firstResult.sessionId);
      assert.equal(secondResult.result?.stdout, "device-only-b");

      const started = await callTool(child, getStdout, 6, "start_command", {
        deviceId: local.id,
        command: process.execPath,
        args: ["-e", "process.stdout.write('job-device-only')"],
        shell: false,
      });
      assert.equal(isToolError(started), false, firstText(started));
      const jobPayload = parseToolJson<{
        sessionId?: string;
        job?: { jobId?: string; status?: string };
      }>(started);
      assert.equal(jobPayload.sessionId, firstResult.sessionId);
      assert.ok(jobPayload.job?.jobId);

      const status = await callTool(child, getStdout, 7, "get_job", {
        deviceId: local.id,
        jobId: jobPayload.job?.jobId,
      });
      assert.equal(isToolError(status), false, firstText(status));

      const logs = await callTool(child, getStdout, 8, "job_logs", {
        deviceId: local.id,
        jobId: jobPayload.job?.jobId,
        tail: 2000,
      });
      assert.equal(isToolError(logs), false, firstText(logs));
    } finally {
      child.kill("SIGTERM");
    }
  });
});
