import { Emitter, Event, ProxyChannel, type ChannelClient, type IDisposable } from "@zcode/rpc";
import type { ITerminalService } from "@zcode/services";
import {
  ServiceChannels,
  STANDALONE_TERMINAL_OWNER_CLOSE_API_PATH,
  STANDALONE_TERMINAL_OWNER_CLOSE_CODE,
  STANDALONE_TERMINAL_OWNER_SUBPROTOCOL,
  STANDALONE_TERMINAL_OWNER_SUBPROTOCOL_PREFIX,
  type StandaloneTerminalOwnerState,
} from "@zcode/shared";

const RESUME_TOKEN_STORAGE_KEY = "zcode-standalone-terminal-owner:v1";
const WS_READY_STATE_OPEN = 1;
/** owner 对账遇到瞬时异常时的短延迟重试节奏（最多 2 次重试）；用尽后才放弃。 */
const OWNER_STATE_RETRY_DELAYS_MS = [300, 1_000] as const;

export interface StandaloneTerminalOwnerClientOptions {
  /** 页面退出时若 WS 尚未打开，通过同源 keepalive HTTP 提前回收已签发的 owner。默认 POST 关闭接口。 */
  closeWithoutOpenSocket?: (resumeToken: string) => void;
}

interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getSessionStorage(): SessionStorageLike | undefined {
  return (globalThis as { sessionStorage?: SessionStorageLike }).sessionStorage;
}

function readStoredResumeToken(): string | undefined {
  try {
    return getSessionStorage()?.getItem(RESUME_TOKEN_STORAGE_KEY)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function writeStoredResumeToken(token: string | undefined): void {
  try {
    const storage = getSessionStorage();
    if (token) storage?.setItem(RESUME_TOKEN_STORAGE_KEY, token);
    else storage?.removeItem(RESUME_TOKEN_STORAGE_KEY);
  } catch {
    // 隐私模式或禁用 storage 时只保留内存令牌。
  }
}

function postCloseWithKeepalive(resumeToken: string): void {
  void fetch(STANDALONE_TERMINAL_OWNER_CLOSE_API_PATH, {
    method: "POST",
    keepalive: true,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resumeToken }),
  }).catch(() => {});
}

function createConnectionClosedError(): Error {
  const error = new Error("WebSocket connection closed");
  error.name = "ConnectionClosed";
  return error;
}

/**
 * 独立 Web 页面级终端 owner 协调。
 *
 * 底部与侧栏都可能持有旧代理，因此终端 ID 在页面内保持唯一，绝不把旧 PTY 的操作交给新 owner。
 * 本模块只负责：resumeToken（sessionStorage）、子协议握手、重连快照对账、页面退出时的显式回收；
 * 传输与重连由 websocket.ts / reconnectingChannelClient.ts 持有。
 */
export function createStandaloneTerminalOwnerClient(
  options: StandaloneTerminalOwnerClientOptions = {},
) {
  type Connection = { socket: WebSocket; ownerId: string; service: ITerminalService };
  type PendingConnection = {
    socket: WebSocket;
    ready: Promise<Connection>;
    rejectReady: (error: Error) => void;
    cancelled: boolean;
  };
  interface Terminal {
    id: string;
    ownerId: string;
    remoteId: string;
    data: Emitter<string>;
    exit: Emitter<number>;
    subscriptions: IDisposable[];
    closed: boolean;
  }
  let activeSocket: WebSocket | undefined;
  let connection: Connection | undefined;
  let pending: PendingConnection | undefined;
  let resumeToken: string | undefined = readStoredResumeToken();
  let pageClosed = false;
  let sequence = 0;
  const terminals = new Map<string, Terminal>();
  const closeWithoutOpenSocket = options.closeWithoutOpenSocket ?? postCloseWithKeepalive;

  function unbind(terminal: Terminal) {
    for (const subscription of terminal.subscriptions.splice(0)) subscription.dispose();
  }

  function finish(terminal: Terminal, exitCode?: number) {
    if (!terminals.delete(terminal.id)) return;
    unbind(terminal);
    if (!terminal.closed && exitCode !== undefined) terminal.exit.fire(exitCode);
    terminal.data.dispose();
    terminal.exit.dispose();
  }

  function bind(terminal: Terminal, current: Connection) {
    terminal.subscriptions.push(
      current.service.onDynamicData(terminal.remoteId)((data) => {
        if (connection === current && !terminal.closed) terminal.data.fire(data);
      }),
      current.service.onDynamicExit(terminal.remoteId)((code) => {
        if (connection === current) finish(terminal, code);
      }),
    );
  }

  function disposeRemote(terminal: Terminal, current: Connection) {
    void current.service.dispose({ id: terminal.remoteId }).then(
      () => finish(terminal),
      () => {}, // 无回包时由重连对账或服务端 owner 回收。
    );
  }

  function cancelPending(target: PendingConnection) {
    target.cancelled = true;
    target.rejectReady(createConnectionClosedError());
  }

  async function getReadyConnection(): Promise<Connection> {
    if (pageClosed) throw createConnectionClosedError();
    if (pending) return pending.ready;
    if (connection) return connection;
    throw createConnectionClosedError();
  }

  /** 断线期间不接收、不重放输入；旧代际回包也不影响新终端。 */
  async function resolveLiveConnection(id: string): Promise<{
    terminal: Terminal;
    current: Connection;
  } | null> {
    const terminal = terminals.get(id);
    if (!terminal || terminal.closed || pageClosed) return null;
    let current: Connection | undefined = connection;
    if (!current && pending) {
      try {
        current = await pending.ready;
      } catch {
        return null;
      }
    }
    if (!current || connection !== current || terminal.closed || !terminals.has(id) || pageClosed) {
      return null;
    }
    return { terminal, current };
  }

  const service: ITerminalService = {
    async create(params) {
      const current = await getReadyConnection();
      const result = await current.service.create(params);
      if (connection !== current || pageClosed) {
        if (connection && connection.ownerId === current.ownerId && !pageClosed) {
          void connection.service.dispose({ id: result.id }).catch(() => {});
        } else if (pending && !pageClosed) {
          // 正在同页重连时等待新连接确认同一 owner 后清理孤儿 PTY。
          void pending.ready
            .then((next) =>
              next.ownerId === current.ownerId && !pageClosed
                ? next.service.dispose({ id: result.id })
                : undefined,
            )
            .catch(() => {});
        }
        throw createConnectionClosedError();
      }
      const terminal: Terminal = {
        id: String(++sequence),
        ownerId: current.ownerId,
        remoteId: result.id,
        data: new Emitter(),
        exit: new Emitter(),
        subscriptions: [],
        closed: false,
      };
      terminals.set(terminal.id, terminal);
      bind(terminal, current);
      return { ...result, id: terminal.id };
    },
    async write({ id, data }) {
      const live = await resolveLiveConnection(id);
      if (!live) return;
      await live.current.service.write({ id: live.terminal.remoteId, data }).catch(() => {});
    },
    async resize({ id, cols, rows }) {
      const live = await resolveLiveConnection(id);
      if (!live) return;
      await live.current.service.resize({ id: live.terminal.remoteId, cols, rows });
    },
    async dispose({ id }) {
      const terminal = terminals.get(id);
      if (!terminal || terminal.closed) return;
      terminal.closed = true;
      unbind(terminal);
      if (connection) {
        disposeRemote(terminal, connection);
      } else if (pending && !pageClosed) {
        void pending.ready
          .then((current) => {
            if (connection === current && terminals.has(id) && !pageClosed) {
              disposeRemote(terminal, current);
            }
          })
          .catch(() => {});
      }
    },
    async listTerminalIdsUnderPath(params) {
      if (pageClosed || (!connection && !pending)) return [];
      let current: Connection;
      try {
        current = await getReadyConnection();
      } catch (error) {
        if (error instanceof Error && error.name === "ConnectionClosed") return [];
        throw error;
      }
      const ids = new Set(await current.service.listTerminalIdsUnderPath(params));
      return [...terminals.values()]
        .filter((terminal) => !terminal.closed && ids.has(terminal.remoteId))
        .map((terminal) => terminal.id);
    },
    onDynamicData: (id) => terminals.get(id)?.data.event ?? Event.None,
    onDynamicExit: (id) => terminals.get(id)?.exit.event ?? Event.None,
  };

  /**
   * 首屏挂载在 WS open 时立即完成，不阻塞在终端状态查询；
   * 终端作用域就绪仅作用于终端调用。快照对账后才把新连接设为当前 owner。
   */
  function beginConnect(socket: WebSocket, client: ChannelClient): void {
    if (pageClosed) return;
    const remote = ProxyChannel.toService<ITerminalService>(
      client.getChannel(ServiceChannels.Terminal),
    );
    const fetchOwnerState = () =>
      client
        .getChannel(ServiceChannels.Terminal)
        .call<StandaloneTerminalOwnerState>("getStandaloneOwnerState", []);
    activeSocket = socket;
    if (pending && pending.socket !== socket) cancelPending(pending);
    let resolveReady!: (value: Connection) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<Connection>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // 终端尚未被调用时断线/失败不应触发未捕获 Promise 拒绝。
    ready.catch(() => {});
    const currentPending: PendingConnection = { socket, ready, rejectReady, cancelled: false };
    pending = currentPending;
    const isStale = (current?: Connection) =>
      currentPending.cancelled ||
      activeSocket !== socket ||
      pageClosed ||
      (current !== undefined && connection !== current);

    // 偶发对账抖动（单次 RPC 瞬时失败）不应让终端在仍然健康的连接上永久失灵：
    // 仅当本代连接未过期、socket 仍处于 OPEN 时才短延迟重试；连接已断/换代则立即放弃，
    // 交给重连流程重新对账。
    const fetchOwnerStateWithRetry = async (current?: Connection) => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await fetchOwnerState();
        } catch (error) {
          const delay = OWNER_STATE_RETRY_DELAYS_MS[attempt];
          if (
            delay === undefined ||
            isStale(current) ||
            socket.readyState !== WS_READY_STATE_OPEN
          ) {
            throw error;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          // 等待期间连接可能已关闭或换代：不再重试，沿用原始错误。
          if (isStale(current) || socket.readyState !== WS_READY_STATE_OPEN) throw error;
        }
      }
    };

    void (async () => {
      try {
        const state1 = await fetchOwnerStateWithRetry();
        if (isStale()) {
          rejectReady(createConnectionClosedError());
          return;
        }
        resumeToken = state1.resumeToken;
        writeStoredResumeToken(resumeToken);
        const current: Connection = { socket, service: remote, ownerId: state1.ownerId };
        connection = current;

        const activeIds = new Set(state1.terminalIds);
        const tracked = new Set<string>();
        const reboundTerminals: Terminal[] = [];
        for (const terminal of Array.from(terminals.values())) {
          unbind(terminal);
          if (terminal.ownerId !== state1.ownerId || !activeIds.has(terminal.remoteId)) {
            finish(terminal, 1);
            continue;
          }
          tracked.add(terminal.remoteId);
          if (terminal.closed) {
            disposeRemote(terminal, current);
          } else {
            bind(terminal, current);
            reboundTerminals.push(terminal);
          }
        }
        // 创建已到 Host、但页面没有收到 ID 时，不把那个无人持有的终端留在旧 owner。
        for (const id of activeIds) {
          if (!tracked.has(id)) void remote.dispose({ id }).catch(() => {});
        }

        // Close race：首份快照之后、onDynamicExit 订阅建立前若有 PTY 退出，
        // 紧随订阅之后再读取一次有序快照，立刻清理在窗口期退出的终端。
        if (reboundTerminals.length > 0) {
          const state2 = await fetchOwnerStateWithRetry(current);
          if (isStale(current)) {
            rejectReady(createConnectionClosedError());
            return;
          }
          const stillActiveIds = new Set(state2.terminalIds);
          for (const terminal of reboundTerminals) {
            if (terminal.ownerId !== state2.ownerId || !stillActiveIds.has(terminal.remoteId)) {
              finish(terminal, 1);
            }
          }
        }

        if (pending === currentPending) pending = undefined;
        resolveReady(current);
      } catch (error) {
        if (connection?.socket === socket) connection = undefined;
        if (pending === currentPending) pending = undefined;
        rejectReady(
          error instanceof Error ? error : new Error("Standalone terminal owner unavailable"),
        );
      }
    })();
  }

  return {
    service,
    /** 以 sessionStorage 中的 resumeToken 续接 owner；无令牌时请求全新 owner。 */
    getSubprotocol(): string {
      return resumeToken
        ? `${STANDALONE_TERMINAL_OWNER_SUBPROTOCOL_PREFIX}${resumeToken}`
        : STANDALONE_TERMINAL_OWNER_SUBPROTOCOL;
    },
    isClosed(): boolean {
      return pageClosed;
    },
    trackSocket(socket: WebSocket): void {
      if (!pageClosed) activeSocket = socket;
    },
    beginConnect,
    disconnect(socket: WebSocket): void {
      if (activeSocket === socket) activeSocket = undefined;
      if (pending?.socket === socket) {
        const cancelledPending = pending;
        pending = undefined;
        cancelPending(cancelledPending);
      }
      if (connection?.socket === socket) {
        connection = undefined;
        for (const terminal of terminals.values()) unbind(terminal);
      }
    },
    /** 页面真实退出：关闭 owner 并清除令牌；WS 已开走 4001 帧，否则走同源 keepalive 回收。 */
    close(): void {
      if (pageClosed) return;
      pageClosed = true;
      const socket = activeSocket;
      const token = resumeToken;
      if (pending) {
        const cancelledPending = pending;
        pending = undefined;
        cancelPending(cancelledPending);
      }
      if (socket && socket.readyState === WS_READY_STATE_OPEN) {
        socket.close(STANDALONE_TERMINAL_OWNER_CLOSE_CODE);
      } else if (token) {
        closeWithoutOpenSocket(token);
      }
      writeStoredResumeToken(undefined);
      resumeToken = undefined;
      activeSocket = undefined;
      connection = undefined;
      for (const terminal of Array.from(terminals.values())) {
        terminal.closed = true;
        finish(terminal);
      }
    },
  };
}

export type StandaloneTerminalOwnerClient = ReturnType<typeof createStandaloneTerminalOwnerClient>;
