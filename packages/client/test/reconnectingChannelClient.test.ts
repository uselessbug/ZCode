import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Emitter, type ChannelClient } from "@zcode/rpc";
import {
  ReconnectingChannelClient,
  isReconnectWaitableCommand,
} from "../src/reconnectingChannelClient.js";

type CallRecord = { channel: string; command: string };

function createFakeClient() {
  const calls: CallRecord[] = [];
  const emitter = new Emitter<unknown>();
  let listenerCount = 0;
  let disposeReason: Error | undefined;
  let disposed = false;
  const client = {
    getChannel: (channel: string) => ({
      call: async (command: string) => {
        calls.push({ channel, command });
        return `ok:${command}`;
      },
      listen: () => (listener: (value: unknown) => void) => {
        listenerCount += 1;
        const sub = emitter.event(listener);
        return {
          dispose() {
            listenerCount -= 1;
            sub.dispose();
          },
        };
      },
    }),
    dispose(reason?: Error) {
      disposed = true;
      disposeReason = reason;
    },
  } as unknown as ChannelClient;
  return {
    client,
    calls,
    emit: (value: unknown) => emitter.fire(value),
    get listenerCount() {
      return listenerCount;
    },
    get disposed() {
      return disposed;
    },
    get disposeReason() {
      return disposeReason;
    },
  };
}

describe("ReconnectingChannelClient", () => {
  it("rejects calls with ConnectionClosed while detached, without queueing", async () => {
    const hub = new ReconnectingChannelClient();
    const channel = hub.getChannel<{ call(command: string): Promise<unknown> }>("svc");
    await assert.rejects(channel.call("ping"), { name: "ConnectionClosed" });
  });

  it("keeps channel references stable and routes calls to the latest client", async () => {
    // 关闭重连窗口等待，验证 detach 后调用以 ConnectionClosed 立即拒绝的基线语义。
    const hub = new ReconnectingChannelClient({ waitForReconnectMs: 0 });
    const channel = hub.getChannel<{ call(command: string): Promise<unknown> }>("svc");
    const first = createFakeClient();
    hub.attach(first.client);
    assert.equal(await channel.call("a"), "ok:a");
    hub.detach();
    assert.equal(first.disposed, true);
    await assert.rejects(channel.call("b"), { name: "ConnectionClosed" });
    const second = createFakeClient();
    hub.attach(second.client);
    assert.equal(await channel.call("c"), "ok:c");
  });

  it("rebinds live event subscriptions on reconnect and fires onDidReconnect only after the first attach", () => {
    const hub = new ReconnectingChannelClient();
    const channel = hub.getChannel<{
      listen(event: string): (l: (v: unknown) => void) => { dispose(): void };
    }>("svc");
    let reconnects = 0;
    hub.onDidReconnect(() => {
      reconnects += 1;
    });
    const received: unknown[] = [];
    const subscription = channel.listen("evt")((value) => received.push(value));

    const first = createFakeClient();
    hub.attach(first.client);
    assert.equal(reconnects, 0);
    first.emit(1);

    hub.detach();
    assert.equal(first.listenerCount, 0);

    const second = createFakeClient();
    hub.attach(second.client);
    assert.equal(reconnects, 1);
    assert.equal(second.listenerCount, 1);
    second.emit(2);
    first.emit(99);
    assert.deepEqual(received, [1, 2]);

    subscription.dispose();
    assert.equal(second.listenerCount, 0);
  });

  it("ignores a stale detach for a client that is no longer current", () => {
    const hub = new ReconnectingChannelClient();
    const first = createFakeClient();
    const second = createFakeClient();
    hub.attach(first.client);
    hub.attach(second.client);
    hub.detach(first.client);
    assert.equal(hub.isConnected, true);
    assert.equal(second.disposed, false);
  });

  it("increments generation on every attach", () => {
    const hub = new ReconnectingChannelClient();
    assert.equal(hub.generation, 0);
    hub.attach(createFakeClient().client);
    assert.equal(hub.generation, 1);
    hub.detach();
    assert.equal(hub.generation, 1);
    hub.attach(createFakeClient().client);
    assert.equal(hub.generation, 2);
    hub.attach(createFakeClient().client);
    assert.equal(hub.generation, 3);
  });

  it("rejects immediately before the first attach even with a wait window", async () => {
    let demands = 0;
    const hub = new ReconnectingChannelClient({ onDemandConnect: () => (demands += 1) });
    const channel = hub.getChannel<{ call(command: string): Promise<unknown> }>("zcode-agent");
    await assert.rejects(channel.call("helloConversationV4"), { name: "ConnectionClosed" });
    assert.equal(demands, 1);
  });

  describe("reconnect window", () => {
    type Channel = { call(command: string, arg?: unknown): Promise<unknown> };

    it("holds read/handshake/subscribe calls until the next attach and runs them on the new client", async () => {
      let demands = 0;
      const hub = new ReconnectingChannelClient({ onDemandConnect: () => (demands += 1) });
      const agent = hub.getChannel<Channel>("zcode-agent");
      const task = hub.getChannel<Channel>("zcode-task");
      const first = createFakeClient();
      hub.attach(first.client);
      hub.detach();

      const pending = [
        task.call("listTaskList"),
        agent.call("helloConversationV4"),
        agent.call("subscribeSessionsIndexV4"),
      ];
      assert.equal(demands, 3);
      let settled = false;
      void Promise.allSettled(pending).then(() => (settled = true));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false);

      const second = createFakeClient();
      hub.attach(second.client);
      assert.deepEqual(await Promise.all(pending), [
        "ok:listTaskList",
        "ok:helloConversationV4",
        "ok:subscribeSessionsIndexV4",
      ]);
      assert.deepEqual(
        second.calls.map((call) => `${call.channel}.${call.command}`),
        [
          "zcode-task.listTaskList",
          "zcode-agent.helloConversationV4",
          "zcode-agent.subscribeSessionsIndexV4",
        ],
      );
      assert.equal(first.calls.length, 0);
    });

    it("rejects side-effect writes immediately and never queues or replays them", async () => {
      let demands = 0;
      const hub = new ReconnectingChannelClient({ onDemandConnect: () => (demands += 1) });
      const writes: Array<[string, string]> = [
        ["zcode-agent", "sendConversationCommandV4"],
        ["zcode-agent", "sendPrompt"],
        ["zcode-agent", "stopTurn"],
        ["zcode-agent", "deleteSession"],
        ["zcode-agent", "permanentlyDeleteSession"],
        ["zcode-agent", "purgeSession"],
        ["zcode-agent", "attachmentBeginV4"],
        ["zcode-agent", "attachmentChunkV4"],
        ["zcode-agent", "attachmentCommitV4"],
        ["terminal", "write"],
        ["terminal", "create"],
        ["project", "saveProject"],
        ["project", "deleteProject"],
        ["project", "deleteProjectData"],
        ["project", "restoreProject"],
        ["setting", "update"],
        ["setting", "saveUserInstructions"],
        ["memory", "saveMemory"],
        ["memory", "saveProjectMemoryFile"],
        ["memory", "clearMemory"],
        ["zcode-task", "sendPrompt"],
        ["zcode-task", "archiveTask"],
        ["zcode-task", "unarchiveTask"],
        ["zcode-task", "deleteTask"],
        ["zcode-task", "deleteArchivedTask"],
        ["zcode-task", "deleteArchivedTasks"],
        ["zcode-task", "permanentlyDeleteArchivedTask"],
        ["zcode-task", "renameTask"],
        ["zcode-task", "setTaskPinned"],
        // 严格白名单：以下写/动作命令此前不在黑名单内，现在同样必须立即拒绝。
        ["git", "commit"],
        ["git", "push"],
        ["git", "stagePaths"],
        ["git", "unstagePaths"],
        ["git", "discardPaths"],
        ["zcode-agent", "runAutomationNow"],
        ["zcode-agent", "attachmentAbortV4"],
        ["zcode-agent", "respondProviderRuntimeHeaders"],
        ["zcode-task", "createTask"],
        ["zcode-task", "respondPermission"],
        ["managed-worktrees", "forkToWorktree"],
        ["zcode-agent", "executeSessionDeletion"],
        ["unknown-channel", "anyFutureWriteCommand"],
      ];
      const first = createFakeClient();
      hub.attach(first.client);
      hub.detach();

      for (const [channelName, command] of writes) {
        await assert.rejects(hub.getChannel<Channel>(channelName).call(command), {
          name: "ConnectionClosed",
        });
      }
      assert.equal(demands, writes.length);

      const second = createFakeClient();
      hub.attach(second.client);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(second.calls, []);
    });

    it("waits for reconnect on whitelisted read/handshake/subscribe commands and rejects others at once", async () => {
      const hub = new ReconnectingChannelClient({ waitForReconnectMs: 500 });
      hub.attach(createFakeClient().client);
      hub.detach();
      const waitable = [
        ["zcode-task", "listTaskList"],
        ["project", "readTree"],
        ["zcode-agent", "helloConversationV4"],
        ["zcode-agent", "initializeConversationV4"],
        ["zcode-agent", "subscribeConversationV4"],
        ["zcode-agent", "resyncConversationV4"],
        ["zcode-agent", "subscribeSessionsIndexV4"],
        ["zcode-agent", "resyncSessionsIndexV4"],
      ] as const;
      const immediate = [
        ["git", "push"],
        ["zcode-agent", "runAutomationNow"],
        ["zcode-agent", "attachmentAbortV4"],
      ] as const;
      for (const [channelName, command] of waitable) {
        assert.equal(isReconnectWaitableCommand(channelName, command), true, command);
      }
      // 写/动作命令：0ms 立即拒绝，远小于 500ms 等待窗口。
      for (const [channelName, command] of immediate) {
        assert.equal(isReconnectWaitableCommand(channelName, command), false, command);
        const started = Date.now();
        await assert.rejects(hub.getChannel<Channel>(channelName).call(command), {
          name: "ConnectionClosed",
        });
        assert.ok(Date.now() - started < 100, `${command} must reject immediately`);
      }
      // 白名单命令：断线期间保持挂起，重连后在新连接上执行。
      const pending = waitable.map(([channelName, command]) =>
        hub.getChannel<Channel>(channelName).call(command),
      );
      let settled = false;
      void Promise.allSettled(pending).then(() => (settled = true));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "whitelisted commands must keep waiting");
      const second = createFakeClient();
      hub.attach(second.client);
      await Promise.all(pending);
      assert.deepEqual(
        second.calls.map((call) => `${call.channel}.${call.command}`),
        waitable.map(([channelName, command]) => `${channelName}.${command}`),
      );
    });

    it("rejects with ConnectionClosed once the wait timeout elapses", async () => {
      const hub = new ReconnectingChannelClient({ waitForReconnectMs: 20 });
      hub.attach(createFakeClient().client);
      hub.detach();
      const started = Date.now();
      await assert.rejects(hub.getChannel<Channel>("zcode-task").call("listTaskList"), {
        name: "ConnectionClosed",
      });
      assert.ok(Date.now() - started >= 15);
      // 迟到的 attach 不应再执行已超时的调用。
      const second = createFakeClient();
      hub.attach(second.client);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(second.calls, []);
    });

    it("rejects waiting calls on dispose", async () => {
      const hub = new ReconnectingChannelClient();
      hub.attach(createFakeClient().client);
      hub.detach();
      const pending = hub.getChannel<Channel>("zcode-task").call("listTaskList");
      hub.dispose();
      await assert.rejects(pending, { name: "ConnectionClosed" });
    });

    it("rejects waiting calls when their cancellation token fires", async () => {
      const hub = new ReconnectingChannelClient();
      hub.attach(createFakeClient().client);
      hub.detach();
      const emitter = new Emitter<void>();
      const token = { isCancellationRequested: false, onCancellationRequested: emitter.event };
      const pending = hub
        .getChannel<{
          call(command: string, arg?: unknown, token?: unknown): Promise<unknown>;
        }>("zcode-task")
        .call("listTaskList", undefined, token);
      emitter.fire();
      await assert.rejects(pending, { name: "ConnectionClosed" });
      const second = createFakeClient();
      hub.attach(second.client);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(second.calls, []);
    });

    it("does not wait when waitForReconnectMs is 0", async () => {
      const hub = new ReconnectingChannelClient({ waitForReconnectMs: 0 });
      hub.attach(createFakeClient().client);
      hub.detach();
      await assert.rejects(hub.getChannel<Channel>("zcode-task").call("listTaskList"), {
        name: "ConnectionClosed",
      });
    });

    it("callCurrent rejects synchronously without waiting or demanding a connection", async () => {
      let demands = 0;
      const hub = new ReconnectingChannelClient({ onDemandConnect: () => (demands += 1) });
      const first = createFakeClient();
      hub.attach(first.client);
      assert.equal(await hub.callCurrent("system", "info"), "ok:info");
      hub.detach();
      await assert.rejects(hub.callCurrent("system", "info"), { name: "ConnectionClosed" });
      assert.equal(demands, 0);
    });
  });
});
