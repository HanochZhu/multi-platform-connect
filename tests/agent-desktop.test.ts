import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agentDesktopAvailable,
  getAgentDesktopDisplay,
  resolveAgentDesktopBinary,
  toAgentDesktopPixel,
} from "../src/agent-desktop.js";
import { getDisplayInfo } from "../src/display.js";
import { captureScreenshot } from "../src/screenshot.js";

describe("agent-desktop backend", () => {
  it("resolves the bundled agent-desktop binary", () => {
    const binary = resolveAgentDesktopBinary();
    assert.ok(binary, "expected agent-desktop to be installed with this package");
    assert.equal(agentDesktopAvailable(), true);
  });

  it("reports primary display pixels that match the screenshot", async () => {
    const desktop = await getAgentDesktopDisplay();
    assert.ok(desktop.pixelWidth > 0);
    assert.ok(desktop.pixelHeight > 0);
    assert.ok(desktop.scale >= 1);
    assert.equal(Math.round(desktop.pointWidth * desktop.scale), desktop.pixelWidth);
    assert.equal(Math.round(desktop.pointHeight * desktop.scale), desktop.pixelHeight);

    const display = await getDisplayInfo();
    assert.equal(display.pixelWidth, desktop.pixelWidth);
    assert.equal(display.pixelHeight, desktop.pixelHeight);

    const shot = await captureScreenshot();
    assert.equal(shot.width, desktop.pixelWidth);
    assert.equal(shot.height, desktop.pixelHeight);
  });

  it("converts point coordinates into screenshot pixels", async () => {
    const display = await getAgentDesktopDisplay();
    const pixel = toAgentDesktopPixel(display, display.pointWidth, display.pointHeight, "point");
    assert.equal(Math.round(pixel.x), display.pixelWidth);
    assert.equal(Math.round(pixel.y), display.pixelHeight);
    const same = toAgentDesktopPixel(display, 12, 34, "pixel");
    assert.deepEqual(same, { x: 12, y: 34 });
  });
});
