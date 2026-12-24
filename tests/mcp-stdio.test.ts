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

describe("mcp stdio", () => {
  it("lists tools and returns devices over MCP", async () => {
    const child = spawn(process.execPath, ["bin/mpc.js", "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MPC_AGENT_PORT: "17992" },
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
        "select_device",
        "get_selected_device",
        "screenshot",
        "run_command",
        "computer_observe",
        "computer_move",
        "computer_click",
        "computer_drag",
        "computer_scroll",
        "computer_type",
        "computer_key",
      ]);

      send(child, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_devices", arguments: { refresh: true } },
      });
      const devices = await waitForId(() => stdout, 3, 20_000);
      const text = firstText(devices);
      assert.ok(text);
      const payload = JSON.parse(text) as {
        count: number;
        devices: Array<{ authorized: boolean; source?: string }>;
      };
      assert.ok(payload.count >= 1);
      assert.equal(
        payload.devices.some((device) => device.authorized && device.source === "local"),
        true,
      );
    } finally {
      child.kill("SIGTERM");
    }
  });
});
