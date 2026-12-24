import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";
import { getDisplayInfo, toPoint } from "../src/display.js";
import { performInput } from "../src/input.js";
import { captureScreenshot } from "../src/screenshot.js";

function isSkippableInputError(message: string): boolean {
  return (
    message.includes("Accessibility") ||
    message.includes("not permitted") ||
    message.includes("PERM_DENIED")
  );
}

describe("computer use", () => {
  it("reports display size and converts screenshot pixels to pointer points", async () => {
    const display = await getDisplayInfo();
    assert.ok(display.pixelWidth > 0);
    assert.ok(display.pixelHeight > 0);
    assert.ok(display.pointWidth > 0);
    assert.ok(display.pointHeight > 0);
    assert.ok(display.scale >= 1);
    const point = toPoint(display, display.pixelWidth, display.pixelHeight, "pixel");
    assert.equal(Math.round(point.x), Math.round(display.pointWidth));
    assert.equal(Math.round(point.y), Math.round(display.pointHeight));
    const shot = await captureScreenshot();
    assert.equal(shot.width, display.pixelWidth);
    assert.equal(shot.height, display.pixelHeight);
  });

  it("exposes display and input behind the shared token", async () => {
    const token = "computer-use-token";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-cu",
      deviceName: "cu-mac",
      advertise: false,
    });
    const client = new AgentClient("127.0.0.1", agent.port, token);
    const stranger = new AgentClient("127.0.0.1", agent.port, "wrong-token");

    try {
      const info = await client.info();
      assert.equal(info.capabilities.computerUse, true);
      const session = await client.createControlSession();
      const display = await client.display(5_000, session.sessionId);
      assert.ok(display.pixelWidth > 0);
      await assert.rejects(() => stranger.display(), /unauthorized/);
      await client.endControlSession(session.sessionId);
    } finally {
      await agent.close();
    }
  });

  it("can move the pointer to its current position", async (t) => {
    const display = await getDisplayInfo();
    try {
      const result = await performInput({
        action: "move",
        x: display.cursor.x,
        y: display.cursor.y,
      });
      assert.equal(result.ok, true);
      assert.equal(result.action, "move");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isSkippableInputError(message)) {
        t.skip(message);
        return;
      }
      throw error;
    }
  });
});
