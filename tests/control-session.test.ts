import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startAgent } from "../src/agent-server.js";
import { AgentClient } from "../src/client.js";
import { ControlConversationStore, ControlSessionStore } from "../src/control-session.js";

function echoExec(marker: string): {
  command: string;
  args: string[];
  shell: false;
} {
  return {
    command: process.execPath,
    args: ["-e", `process.stdout.write(${JSON.stringify(marker)})`],
    shell: false,
  };
}

describe("control sessions", () => {
  it("allows multiple live control sessions and keeps keyboard exclusive", () => {
    const store = new ControlSessionStore("device-1");
    const first = store.create({ id: "controller-a", name: "chat-a" });
    const second = store.create({ id: "controller-b", name: "chat-b" });

    assert.equal(store.list().length, 2);
    assert.equal(store.require(first.sessionId).controllerName, "chat-a");
    assert.notEqual(second.sessionId, first.sessionId);

    store.claimInput(first.sessionId);
    assert.equal(store.inputHolder(), first.sessionId);
    assert.throws(() => store.claimInput(second.sessionId), /held by chat-a/);
    store.claimInput(first.sessionId);

    assert.equal(store.end(first.sessionId), true);
    store.claimInput(second.sessionId);
    assert.equal(store.inputHolder(), second.sessionId);
    assert.equal(store.list().length, 1);
  });

  it("expires idle sessions", () => {
    let now = 1_000;
    const store = new ControlSessionStore("device-1", 50, () => now);
    const session = store.create();
    now = 1_060;
    assert.equal(store.get(session.sessionId), undefined);
  });

  it("keeps controller conversations isolated by session id", () => {
    const conversations = new ControlConversationStore();
    conversations.remember({
      sessionId: "session-a",
      deviceId: "windows",
      createdAt: "2026-12-24T00:00:00.000Z",
    });
    conversations.remember({
      sessionId: "session-b",
      deviceId: "mac",
      createdAt: "2026-12-24T00:00:01.000Z",
    });

    assert.equal(conversations.require("session-a").deviceId, "windows");
    assert.equal(conversations.require("session-b").deviceId, "mac");
    conversations.forget("session-a");
    assert.throws(() => conversations.require("session-a"), /select_device/);
    assert.equal(conversations.require("session-b").deviceId, "mac");
    assert.equal(conversations.findByDeviceId("mac")?.sessionId, "session-b");
    assert.equal(conversations.findByDeviceId("windows"), undefined);
  });

  it("returns a session id to the controller and rejects unknown sessions", async () => {
    const token = "session-token";
    const agent = await startAgent({
      port: 0,
      token,
      deviceId: "device-session",
      deviceName: "session-mac",
      advertise: false,
    });
    const client = new AgentClient("127.0.0.1", agent.port, token, {
      deviceId: "controller-1",
      deviceName: "controller-mac",
    });
    const other = new AgentClient("127.0.0.1", agent.port, token, {
      deviceId: "controller-2",
      deviceName: "controller-linux",
    });

    try {
      const first = await client.createControlSession();
      assert.equal(first.ok, true);
      assert.ok(first.sessionId);
      assert.equal(first.deviceId, "device-session");

      const reused = await client.createControlSession();
      assert.notEqual(reused.sessionId, first.sessionId);
      const otherSession = await other.createControlSession();
      assert.ok(otherSession.sessionId);

      const listed = await client.listControlSessions();
      assert.equal(listed.sessions.length, 3);
      assert.equal(
        listed.sessions.some((session) => session.controllerId === "controller-1"),
        true,
      );
      await client.endControlSession(reused.sessionId);
      await other.endControlSession(otherSession.sessionId);

      const result = await client.exec(echoExec("session-ok"), undefined, first.sessionId);
      assert.equal(result.stdout, "session-ok");

      await assert.rejects(() => client.exec(echoExec("no-session")), /sessionId is required/);
      await assert.rejects(
        () => client.exec(echoExec("nope"), undefined, "missing-session"),
        /Unknown or expired control session/,
      );

      await client.endControlSession(first.sessionId);
      await assert.rejects(
        () => client.exec(echoExec("ended"), undefined, first.sessionId),
        /Unknown or expired control session/,
      );

      const second = await other.createControlSession();
      const remaining = await other.exec(echoExec("still-open"), undefined, second.sessionId);
      assert.equal(remaining.stdout, "still-open");
    } finally {
      await agent.close();
    }
  });
});
