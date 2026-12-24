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
  it("issues a distinct session id for each control conversation", () => {
    const store = new ControlSessionStore("device-1");
    const first = store.create({ id: "controller-a", name: "chat-a" });
    const second = store.create({ id: "controller-a", name: "chat-a" });
    const third = store.create({ id: "controller-b", name: "chat-b" });

    assert.notEqual(first.sessionId, second.sessionId);
    assert.notEqual(second.sessionId, third.sessionId);
    assert.equal(store.list().length, 3);
    assert.equal(store.require(first.sessionId).controllerName, "chat-a");
    assert.equal(store.end(first.sessionId), true);
    assert.equal(store.get(first.sessionId), undefined);
    assert.equal(store.get(second.sessionId)?.sessionId, second.sessionId);
    assert.equal(store.get(third.sessionId)?.sessionId, third.sessionId);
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
    assert.throws(() => conversations.require("session-a"), /create_control/);
    assert.equal(conversations.require("session-b").deviceId, "mac");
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
      const second = await other.createControlSession();
      const sameController = await client.createControlSession();
      assert.equal(first.ok, true);
      assert.ok(first.sessionId);
      assert.notEqual(first.sessionId, second.sessionId);
      assert.notEqual(first.sessionId, sameController.sessionId);
      assert.equal(first.deviceId, "device-session");

      const listed = await client.listControlSessions();
      assert.equal(listed.sessions.length, 3);

      const result = await client.exec(echoExec("session-ok"), undefined, first.sessionId);
      assert.equal(result.stdout, "session-ok");
      const otherResult = await other.exec(echoExec("other-ok"), undefined, second.sessionId);
      assert.equal(otherResult.stdout, "other-ok");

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

      const remaining = await other.exec(echoExec("still-open"), undefined, second.sessionId);
      assert.equal(remaining.stdout, "still-open");
      const sameControllerResult = await client.exec(
        echoExec("same-controller"),
        undefined,
        sameController.sessionId,
      );
      assert.equal(sameControllerResult.stdout, "same-controller");
    } finally {
      await agent.close();
    }
  });
});
