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
    const child = spawn(process.execPath, ["bin/mpc.js", "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MPC_AGENT_PORT: "17992", MPC_NO_AUTO_UPDATE: "1" },
    });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    try {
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
      const initialized = await waitForId(() => stdout, 1);
      const serverName = (initialized.result as { serverInfo?: { name?: string } } | undefined)
        ?.serverInfo?.name;
      assert.equal(serverName, "mpc");

      send(child, { jsonrpc: "2.0", method: "notifications/initialized" });
      send(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const listed = await waitForId(() => stdout, 2);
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

      const devices = await callTool(child, () => stdout, 3, "list_devices", { refresh: true });
      const text = firstText(devices);
      assert.ok(text);
      const payload = JSON.parse(text) as {
        count: number;
        devices: Array<{ id: string; authorized: boolean; source?: string }>;
      };
      assert.ok(payload.count >= 1);
      const local = payload.devices.find((device) => device.authorized && device.source === "local");
      assert.ok(local);

      const firstControl = await callTool(child, () => stdout, 4, "create_control", {
        deviceId: local.id,
      });
      const firstSession = parseToolJson<{ sessionId?: string }>(firstControl);
      assert.ok(firstSession.sessionId);

      const secondControl = await callTool(child, () => stdout, 5, "create_control", {
        deviceId: local.id,
      });
      assert.equal(isToolError(secondControl), false);
      const reusedSession = parseToolJson<{ sessionId?: string }>(secondControl);
      assert.equal(reusedSession.sessionId, firstSession.sessionId);

      const firstCommand = await callTool(child, () => stdout, 6, "run_command", {
        sessionId: firstSession.sessionId,
        command: process.execPath,
        args: ["-e", "process.stdout.write('session-a')"],
        shell: false,
      });
      const firstResult = parseToolJson<{
        sessionId?: string;
        result?: { stdout?: string };
      }>(firstCommand);
      assert.equal(firstResult.sessionId, firstSession.sessionId);
      assert.equal(firstResult.result?.stdout, "session-a");

      const secondCommand = await callTool(child, () => stdout, 7, "run_command", {
        sessionId: firstSession.sessionId,
        command: process.execPath,
        args: ["-e", "process.stdout.write('session-b')"],
        shell: false,
      });
      const secondResult = parseToolJson<{
        sessionId?: string;
        result?: { stdout?: string };
      }>(secondCommand);
      assert.equal(secondResult.sessionId, firstSession.sessionId);
      assert.equal(secondResult.result?.stdout, "session-b");

      const missing = await callTool(child, () => stdout, 8, "run_command", {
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
});
