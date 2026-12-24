import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captureScreenshot, screenshotSupported } from "../src/screenshot.js";

function isSkippableScreenshotError(message: string): boolean {
  return (
    message.includes("Screen Recording") ||
    message.includes("screencapture failed") ||
    message.includes("No Linux screenshot tool") ||
    message.includes("PERM_DENIED")
  );
}

describe("screenshot", () => {
  it("captures a PNG or JPEG when the platform supports it", async (t) => {
    if (!screenshotSupported()) {
      t.skip("screenshot is not supported on this platform");
      return;
    }
    try {
      const shot = await captureScreenshot();
      assert.ok(shot.bytes > 0);
      assert.ok(shot.data.length > 0);
      assert.ok((shot.width ?? 0) > 0);
      assert.ok((shot.height ?? 0) > 0);
      assert.match(shot.mimeType, /^image\/(png|jpeg)$/);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isSkippableScreenshotError(message)) {
        t.skip(message);
        return;
      }
      throw error;
    }
  });
});
