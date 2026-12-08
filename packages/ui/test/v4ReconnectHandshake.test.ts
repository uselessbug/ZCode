import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  V4_WIRE_PROTOCOL_VERSION,
  conversationSnapshotSchema,
  conversationTopicFrameSchema,
  sessionsIndexTopic,
  type ConversationSnapshot,
  type ConversationTopicFrame,
  type SessionsIndexTopicWireCandidate,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";
import { createAgentConversationTransport } from "../src/v4/agentConversationTransport.js";
import { createAgentSessionsIndexTransport } from "../src/v4/agentSessionsIndexTransport.js";
import {
  ensureAgentV4ConnectionHandshake,
  invalidateAgentV4ConnectionHandshake,
  withAgentV4HandshakeRetry,
} from "../src/v4/agentV4ConnectionHandshake.js";
import type { ConversationStoreState } from "../src/v4/conversationProjectionStore.js";
import { SessionDataLayer } from "../src/v4/sessionDataLayer.js";
import { SessionsIndexStore } from "../src/v4/sessionsIndexStore.js";

const WORKSPACE = { workspacePath: "/tmp/workspace" };
const SESSION_ID = "session-1";
const TOPIC = `conversation/${SESSION_ID}`;
const LOG_EPOCH = "epoch-1";

type Phase = "running" | "completedSuccess";
type Listener<T> = (value: T) => void;

function createEmitter<T>() {
  const listeners = new Set<Listener<T>>();
  return {
    event: (listener: Listener<T>) => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    fire: (value: T) => {
      for (const listener of Array.from(listeners)) listener(value);
    },
    get size() {
      return listeners.size;
    },
  };
}

function buildSnapshot(phase: Phase, seq: number): ConversationSnapshot {
  const done = phase === "completedSuccess";
  return conversationSnapshotSchema.parse({
    protocolVersion: 1,
    sessionId: SESSION_ID,
    logEpoch: LOG_EPOCH,
    seq,
    revision: seq,
    control: control(phase),
    availability: Object.fromEntries(
      [
        "fork",
        "compact",
        "switchModelConfig",
        "setFollowupMode",
        "queueEdit",
        "sendQueuedNow",
        "pauseGoal",
        "resumeGoal",
      ].map((key) => [key, { allowed: true }]),
    ),
    inputRouting: { mode: done ? "startNow" : "enqueue" },
    config: {
      provider: "p",
      model: "m",
      thought: "off",
      followupMode: "queue",
    },
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
  });
}

function control(phase: Phase) {
  const done = phase === "completedSuccess";
  return {
    phase,
    sessionEnded: done,
    canStop: !done,
    stopState: done ? "idle" : "stoppable",
    stopTargetKind: "assistant",
    activeWorks: [],
    lastError: null,
    apiRetry: null,
  } as const;
}

function toWire(
  frame: ConversationTopicFrame,
  deliveryKind: TopicFrameDeliveryKind,
  ordinal: number,
) {
  conversationTopicFrameSchema.parse(frame);
  return {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete" as const,
    deliveryKind,
    logicalFrameId: `${frame.subscriptionId}-${ordinal}`,
    logicalFrameOrdinal: ordinal,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
    frame,
  };
}

/**
 * 模拟服务端：握手按**连接**记录（与真实 Host 一致），新 WebSocket 连接必须重新
 * hello + clientHello，否则任何 RPC 都以 fault.connection.handshakeRequired 拒绝。
 * `agent` 对象引用恒定，对应独立 Web 的稳定 services 门面。
 */
function createFakeHost() {
  const frames = createEmitter<unknown>();
  const reconnected = createEmitter<void>();
  const host = {
    connection: 1,
    handshaken: new Set<number>(),
    phase: "running" as Phase,
    seq: 1,
    down: false,
    hello: 0,
    initialize: 0,
    subscribeBases: [] as Array<{ logEpoch: string; seq: number } | undefined>,
    failNextSubscribeWithHandshakeRequired: false,
    subscriptionCounter: 0,
    activeSubscriptionId: null as string | null,
  };

  const requireConnected = () => {
    if (host.down) {
      const error = new Error("ChannelClient is not connected");
      error.name = "ConnectionClosed";
      throw error;
    }
  };
  const requireHandshake = () => {
    requireConnected();
    if (!host.handshaken.has(host.connection)) {
      throw new Error("fault.connection.handshakeRequired");
    }
  };

  const agent = {
    helloConversationV4: async () => {
      requireConnected();
      host.hello += 1;
      return {
        kind: "hello",
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: `conn-${host.connection}`,
        clientMode: "web-remote-replayable",
        deliveryProfile: "replayable",
        serverTime: Date.now(),
        capabilities: {
          nativeDialogs: false,
          localTerminal: false,
          binaryFrames: false,
          compression: "none",
        },
        auth: {},
      };
    },
    initializeConversationV4: async () => {
      requireConnected();
      host.initialize += 1;
      host.handshaken.add(host.connection);
      return undefined;
    },
    getSessionLifecycle: async () => null,
    subscribeConversationV4: async (params: { base?: { logEpoch: string; seq: number } }) => {
      requireHandshake();
      if (host.failNextSubscribeWithHandshakeRequired) {
        host.failNextSubscribeWithHandshakeRequired = false;
        // 模拟服务端丢失本连接的握手记录（缓存的客户端握手已不可信）。
        host.handshaken.delete(host.connection);
        requireHandshake();
      }
      host.subscribeBases.push(params.base);
      host.subscriptionCounter += 1;
      const subscriptionId = `sub-${host.subscriptionCounter}`;
      host.activeSubscriptionId = subscriptionId;
      const resume =
        params.base !== undefined &&
        params.base.logEpoch === LOG_EPOCH &&
        params.base.seq <= host.seq;
      const frame: ConversationTopicFrame = resume
        ? {
            topic: TOPIC,
            subscriptionId,
            fromSeq: params.base!.seq,
            toSeq: host.seq,
            sentAt: Date.now(),
            payload: {
              kind: "deltas",
              deltas: [
                {
                  op: "state.updated",
                  patch: { control: control(host.phase), revision: host.seq },
                },
              ],
            },
          }
        : {
            topic: TOPIC,
            subscriptionId,
            fromSeq: 0,
            toSeq: host.seq,
            sentAt: Date.now(),
            payload: { kind: "snapshot", snapshot: buildSnapshot(host.phase, host.seq) },
          };
      // 通知可能先于 RPC response 到达，由 transport 的 ACK barrier 暂存。
      frames.fire(toWire(frame, "initial", 1));
      return { ack: { subscriptionId, mode: resume ? "resume" : "snapshot", logEpoch: LOG_EPOCH } };
    },
    resyncConversationV4: async () => {
      requireHandshake();
      throw new Error("not expected");
    },
    unsubscribeConversationV4: async () => {
      requireHandshake();
    },
    queryConversationCommandsV4: async () => {
      requireHandshake();
      return { results: [] };
    },
    onDynamicSessionLifecycle: () => () => ({ dispose() {} }),
    onDynamicConversationFrame: () => frames.event,
    onDynamicLocalTtftFacts: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
    // 独立 Web 重连门面附加的只读传输层元数据。
    getZCodeAgentTransportGeneration: () => host.connection,
    onTransportReconnected: reconnected.event,
  };

  return {
    host,
    agent,
    reconnectedListeners: reconnected,
    /** 手机切后台：旧 WebSocket 断开，服务端在此期间推进到已完成态。 */
    suspend() {
      host.down = true;
    },
    /** 页面回前台：新 WebSocket 建立（新连接号，握手状态为空）并通知上层。 */
    resume({ announce }: { announce: boolean }) {
      host.down = false;
      host.connection += 1;
      if (announce) reconnected.fire();
    },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** 走真实的 SessionDataLayer 帧路由：transport.onFrame -> store.handleFrame，与生产接线一致。 */
function createStore(agent: ReturnType<typeof createFakeHost>["agent"]) {
  const transport = createAgentConversationTransport(
    agent as unknown as Parameters<typeof createAgentConversationTransport>[0],
    WORKSPACE,
  );
  const layer = new SessionDataLayer({ transport, keepWarmMs: 0 });
  const lease = layer.acquire(SESSION_ID);
  return Object.assign(lease.store, {
    close() {
      lease.release();
      layer.dispose();
    },
  });
}

const phaseOf = (state: ConversationStoreState) => state.snapshot?.control.phase;

describe("V4 reconnect handshake regression (phone background/foreground)", () => {
  it("re-handshakes and resumes the conversation via transportReplaced after a WebSocket replacement", async () => {
    const fake = createFakeHost();
    const store = createStore(fake.agent);
    try {
      await waitFor(() => store.getState().snapshot?.seq === 1, "initial snapshot");
      assert.equal(store.getState().status, "live");
      assert.equal(phaseOf(store.getState()), "running");
      assert.equal(fake.host.hello, 1);
      assert.equal(fake.host.initialize, 1);
      assert.deepEqual(fake.host.subscribeBases, [undefined]);

      // 切后台：连接断开，服务端期间把回复推进到完成态 seq 2。
      fake.suspend();
      fake.host.phase = "completedSuccess";
      fake.host.seq = 2;
      // 回前台：新连接要求重新握手；旧缓存若被复用则订阅会抛 handshakeRequired。
      fake.resume({ announce: true });

      await waitFor(() => store.getState().snapshot?.seq === 2, "post-reconnect catch-up");
      const state = store.getState();
      assert.equal(state.status, "live");
      assert.equal(phaseOf(state), "completedSuccess");
      assert.equal(fake.host.hello, 2, "second helloConversationV4 on the new connection");
      assert.equal(
        fake.host.initialize,
        2,
        "second initializeConversationV4 on the new connection",
      );
      // transportReplaced 保留已有水位，带 base 增量续传而不是丢弃屏幕内容。
      assert.deepEqual(fake.host.subscribeBases, [undefined, { logEpoch: LOG_EPOCH, seq: 1 }]);
    } finally {
      store.close();
    }
  });

  it("does not reuse a cached handshake once the transport generation changes", async () => {
    const fake = createFakeHost();
    const service = fake.agent;
    await ensureAgentV4ConnectionHandshake(service as never);
    await ensureAgentV4ConnectionHandshake(service as never);
    assert.equal(fake.host.hello, 1, "same generation reuses the cached promise");
    fake.resume({ announce: false });
    await ensureAgentV4ConnectionHandshake(service as never);
    assert.equal(fake.host.hello, 2, "new generation re-handshakes");
    assert.equal(fake.host.initialize, 2);
    assert.ok(fake.host.handshaken.has(fake.host.connection));
  });

  it("recovers from a stray fault.connection.handshakeRequired by clearing the cache and re-handshaking", async () => {
    const fake = createFakeHost();
    const service = fake.agent as never;
    await ensureAgentV4ConnectionHandshake(service);
    fake.host.handshaken.delete(fake.host.connection);

    let attempts = 0;
    const result = await withAgentV4HandshakeRetry(
      service,
      () => ensureAgentV4ConnectionHandshake(service),
      async () => {
        attempts += 1;
        return fake.agent.queryConversationCommandsV4();
      },
    );
    assert.deepEqual(result, { results: [] });
    assert.equal(attempts, 2);
    assert.equal(fake.host.hello, 2);

    // helloRequired 同样触发；其他错误不吞、不重试。
    invalidateAgentV4ConnectionHandshake(service);
    let helloAttempts = 0;
    await withAgentV4HandshakeRetry(
      service,
      () => ensureAgentV4ConnectionHandshake(service),
      async () => {
        helloAttempts += 1;
        if (helloAttempts === 1) throw new Error("fault.connection.helloRequired");
        return "ok";
      },
    );
    assert.equal(helloAttempts, 2);
    let otherAttempts = 0;
    await assert.rejects(
      withAgentV4HandshakeRetry(
        service,
        () => ensureAgentV4ConnectionHandshake(service),
        async () => {
          otherAttempts += 1;
          throw new Error("fault.something.else");
        },
      ),
      /fault\.something\.else/,
    );
    assert.equal(otherAttempts, 1);
  });

  it("transport-level subscribe survives a handshakeRequired rejection without surfacing an error", async () => {
    const fake = createFakeHost();
    const store = createStore(fake.agent);
    try {
      await waitFor(() => store.getState().snapshot?.seq === 1, "initial snapshot");
      fake.host.failNextSubscribeWithHandshakeRequired = true;
      await store.retry();
      await waitFor(() => store.getState().status === "live", "live after retry");
      assert.equal(store.getState().lastError ?? null, null);
      assert.equal(fake.host.hello, 2, "handshake cache cleared and redone exactly once");
      assert.equal(store.getState().snapshot?.seq, 1);
    } finally {
      store.close();
    }
  });

  it("retry() recovers a store that errored while the connection was down", async () => {
    const fake = createFakeHost();
    const store = createStore(fake.agent);
    try {
      await waitFor(() => store.getState().snapshot?.seq === 1, "initial snapshot");

      // 断线且未收到重连通知时重试：订阅失败，store 停在 error，等待用户点“重新连接”。
      fake.suspend();
      await store.retry();
      assert.equal(store.getState().status, "error");
      assert.match(store.getState().lastError ?? "", /not connected/);

      // 新连接建立（代际递增，握手记录为空）后用户点击重连。
      fake.host.phase = "completedSuccess";
      fake.host.seq = 2;
      fake.resume({ announce: false });
      await store.retry();
      await waitFor(() => store.getState().snapshot?.seq === 2, "snapshot after retry");
      assert.equal(store.getState().status, "live");
      assert.equal(phaseOf(store.getState()), "completedSuccess");
      assert.equal(fake.host.hello, 2);
    } finally {
      store.close();
    }
  });

  it("sessions-index transport re-handshakes and notifies listeners on transport replacement", async () => {
    const fake = createFakeHost();
    const extended = {
      ...fake.agent,
      subscribeSessionsIndexV4: async () => {
        if (!fake.host.handshaken.has(fake.host.connection)) {
          throw new Error("fault.connection.handshakeRequired");
        }
        return { ack: { subscriptionId: "idx-1", mode: "snapshot", logEpoch: "idx" } };
      },
      resyncSessionsIndexV4: async () => ({}),
      unsubscribeSessionsIndexV4: async () => {},
      onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    };
    const transport = createAgentSessionsIndexTransport(
      extended as unknown as Parameters<typeof createAgentSessionsIndexTransport>[0],
      WORKSPACE,
    );
    let restarts = 0;
    const off = transport.onRuntimeRestart(() => {
      restarts += 1;
    });
    await transport.subscribe({});
    assert.equal(fake.host.hello, 1);

    fake.suspend();
    fake.resume({ announce: true });
    assert.equal(restarts, 1);
    // 重订阅在新连接上重新握手后成功，不会命中旧缓存。
    await transport.subscribe({});
    assert.equal(fake.host.hello, 2);

    off();
    assert.equal(
      fake.reconnectedListeners.size,
      0,
      "reconnect listener disposed with the last restart listener",
    );
  });

  it("SessionsIndexStore refreshes running task spinner to completedSuccess on WebSocket reconnect even when onAgentRuntimeLifecycle is present", async () => {
    const fake = createFakeHost();
    const indexFrames = createEmitter<SessionsIndexTopicWireCandidate>();
    const runtimeLifecycle = createEmitter<{
      workspaceKey: string;
      state: "available" | "unavailable";
    }>();
    let nextSubSerial = 0;

    const extended = {
      ...fake.agent,
      // 模拟真实 RemoteServiceAccess：onAgentRuntimeLifecycle 始终存在（曾导致 SessionsIndexStore
      // 走 if/else 二选一分支漏订 onRuntimeRestart，切后台回来任务列表一直停留在转圈圈）。
      onAgentRuntimeLifecycle: (
        listener: Listener<{ workspaceKey: string; state: "available" | "unavailable" }>,
      ) => runtimeLifecycle.event(listener),
      onDynamicSessionsIndexFrame: () => (listener: Listener<SessionsIndexTopicWireCandidate>) =>
        indexFrames.event(listener),
      subscribeSessionsIndexV4: async () => {
        if (fake.host.down) throw new Error("ChannelClient is not connected");
        if (!fake.host.handshaken.has(fake.host.connection)) {
          throw new Error("fault.connection.handshakeRequired");
        }
        const subscriptionId = `idx-${++nextSubSerial}`;
        const topic = sessionsIndexTopic(WORKSPACE.workspacePath);
        queueMicrotask(() => {
          indexFrames.fire({
            wireVersion: V4_WIRE_PROTOCOL_VERSION,
            kind: "complete",
            deliveryKind: "initial",
            logicalFrameId: `${subscriptionId}-1`,
            logicalFrameOrdinal: 1,
            topic,
            subscriptionId,
            frame: {
              topic,
              subscriptionId,
              fromSeq: 0,
              toSeq: fake.host.seq,
              sentAt: Date.now(),
              payload: {
                kind: "snapshot",
                snapshot: {
                  protocolVersion: 1,
                  workspaceId: WORKSPACE.workspacePath,
                  logEpoch: LOG_EPOCH,
                  sessions: [
                    {
                      sessionId: SESSION_ID,
                      workspaceId: WORKSPACE.workspacePath,
                      title: "Mobile task",
                      titleSource: "generated",
                      phase: fake.host.phase,
                      sessionEnded: fake.host.phase === "completedSuccess",
                      hasBackgroundWork: false,
                      hasCompactWork: false,
                      lastActivityAt: 1_000 + fake.host.seq,
                      createdAt: 1_000,
                    },
                  ],
                },
              },
            },
          });
        });
        return { ack: { subscriptionId, mode: "snapshot" as const, logEpoch: LOG_EPOCH } };
      },
      resyncSessionsIndexV4: async () => ({
        ack: {
          subscriptionId: `idx-${nextSubSerial}`,
          mode: "snapshot" as const,
          logEpoch: LOG_EPOCH,
        },
      }),
      unsubscribeSessionsIndexV4: async () => {},
    };

    const transport = createAgentSessionsIndexTransport(
      extended as unknown as Parameters<typeof createAgentSessionsIndexTransport>[0],
      WORKSPACE,
    );
    const indexStore = new SessionsIndexStore();
    try {
      await indexStore.connect(transport, { forceSnapshot: true });
      await waitFor(
        () => indexStore.getState().sessions.get(SESSION_ID)?.phase === "running",
        "initial running task in sessions-index",
      );
      assert.equal(fake.host.hello, 1);

      // 手机切后台期间任务已完成，回前台重建 WebSocket 连接。
      fake.suspend();
      fake.host.phase = "completedSuccess";
      fake.host.seq = 2;
      fake.resume({ announce: true });

      await waitFor(
        () => indexStore.getState().sessions.get(SESSION_ID)?.phase === "completedSuccess",
        "sessions-index task status updated from running to completedSuccess after reconnect",
      );
      assert.equal(fake.host.hello, 2, "re-handshook on new WebSocket connection");
    } finally {
      indexStore.close();
    }
  });

  it("SessionsIndexStore keeps the existing session list when a reconnect subscribe is cut by ConnectionClosed", async () => {
    const frameListeners = new Set<Listener<unknown>>();
    const restartListeners = new Set<
      Listener<"runtimeRestart" | "transportReplaced" | undefined>
    >();
    let subscribeSerial = 0;
    // 第 1 次 subscribe 成功并下发 snapshot；之后进入“弱网抖动”，subscribe 以 ConnectionClosed 拒绝。
    let linkDown = false;
    let pendingInitial: (() => void) | null = null;
    const topic = sessionsIndexTopic(WORKSPACE.workspacePath);
    const transport = {
      subscribe: async () => {
        if (linkDown) {
          const error = new Error("ChannelClient is not connected");
          error.name = "ConnectionClosed";
          throw error;
        }
        const subscriptionId = `idx-flaky-${++subscribeSerial}`;
        // 与真实 transport 一致：ACK 前到达的 initial 帧先暂存，store 绑定 subscriptionId 后由 activate 释放。
        pendingInitial = () => {
          const frame = {
            topic,
            subscriptionId,
            fromSeq: 0,
            toSeq: 1,
            sentAt: Date.now(),
            payload: {
              kind: "snapshot",
              snapshot: {
                protocolVersion: 1,
                workspaceId: WORKSPACE.workspacePath,
                logEpoch: LOG_EPOCH,
                sessions: [
                  {
                    sessionId: SESSION_ID,
                    workspaceId: WORKSPACE.workspacePath,
                    title: "Existing task",
                    titleSource: "generated",
                    phase: "running",
                    sessionEnded: false,
                    hasBackgroundWork: false,
                    hasCompactWork: false,
                    lastActivityAt: 1_001,
                    createdAt: 1_000,
                  },
                ],
              },
            },
          };
          for (const listener of Array.from(frameListeners)) {
            listener({ ...frame }, { deliveryKind: "initial" });
          }
        };
        return { ack: { subscriptionId, mode: "snapshot" as const, logEpoch: LOG_EPOCH } };
      },
      activate: () => {
        const release = pendingInitial;
        pendingInitial = null;
        release?.();
      },
      resync: async () => {
        throw new Error("not expected");
      },
      unsubscribe: async () => {},
      onFrame: (listener: Listener<unknown>) => {
        frameListeners.add(listener);
        return () => void frameListeners.delete(listener);
      },
      onAssemblyFault: () => () => {},
      onRuntimeRestart: (
        listener: Listener<"runtimeRestart" | "transportReplaced" | undefined>,
      ) => {
        restartListeners.add(listener);
        return () => void restartListeners.delete(listener);
      },
    };

    const indexStore = new SessionsIndexStore();
    try {
      await indexStore.connect(
        transport as unknown as Parameters<SessionsIndexStore["connect"]>[0],
        {
          forceSnapshot: true,
        },
      );
      await waitFor(
        () => indexStore.getState().sessions.has(SESSION_ID),
        "initial session list in sessions-index",
      );

      // 重连瞬间链路再次抖动：transportReplaced 触发的 subscribe 被 ConnectionClosed 拒绝。
      linkDown = true;
      for (const listener of Array.from(restartListeners)) listener("transportReplaced");
      await waitFor(
        () => indexStore.getStatus() === "connecting" && subscribeSerial === 1,
        "store waits in connecting state with transient backoff",
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(
        indexStore.getState().sessions.has(SESSION_ID),
        true,
        "existing sessions must not be cleared into an empty list",
      );
      assert.notEqual(
        indexStore.getStatus(),
        "error",
        "ConnectionClosed is transient, not an error",
      );

      // 链路恢复后，瞬时退避重试（250ms）应在无需用户操作的情况下自动恢复 live。
      linkDown = false;
      await waitFor(
        () => indexStore.getStatus() === "live",
        "store recovers to live after backoff",
      );
      assert.equal(indexStore.getState().sessions.get(SESSION_ID)?.title, "Existing task");
    } finally {
      indexStore.close();
    }
  });
});
