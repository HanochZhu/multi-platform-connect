import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  firstConnectionMessage,
  generatePairingCode,
  isPrivateAddress,
  memoryPairingStore,
} from "../src/pairing.js";

describe("pairing", () => {
  it("treats loopback and LAN addresses as private", () => {
    assert.equal(isPrivateAddress("127.0.0.1"), true);
    assert.equal(isPrivateAddress("::ffff:192.168.1.20"), true);
    assert.equal(isPrivateAddress("10.86.98.8"), true);
    assert.equal(isPrivateAddress("8.8.8.8"), false);
  });

  it("remembers a peer after the first prompt", async () => {
    const store = memoryPairingStore();
    assert.equal(await store.isPaired("peer-b"), false);
    await store.remember("peer-b");
    assert.equal(await store.isPaired("peer-b"), true);
    assert.match(
      firstConnectionMessage({ id: "peer-b", name: "lab-linux", address: "10.0.0.8" }),
      /first connection from lab-linux \(peer-b\) from 10.0.0.8/,
    );
  });

  it("builds a 6-digit verification code message for both sides", () => {
    const code = generatePairingCode();
    assert.match(code, /^\d{6}$/);
    assert.match(
      firstConnectionMessage({
        id: "peer-b",
        name: "lab-linux",
        address: "10.0.0.8",
        code: "042681",
        role: "incoming",
      }),
      /verification code 042681/,
    );
    assert.match(
      firstConnectionMessage({
        id: "peer-a",
        name: "lab-mac",
        code: "042681",
        role: "outgoing",
      }),
      /connecting to lab-mac \(peer-a\); verification code 042681/,
    );
  });
});
