import { ChannelClient, SocketProtocol, type Event } from "@zcode/rpc";
import type { IServiceAccessor } from "@zcode/services";
import { STANDALONE_TERMINAL_OWNER_CLOSE_CODE } from "@zcode/shared";
import { ReconnectingChannelClient } from "./reconnectingChannelClient.js";
import { RemoteServiceAccess } from "./remoteServiceAccess.js";
import type { StandaloneTerminalOwnerClient } from "./standaloneTerminalOwnerClient.js";
import { wrapBrowserWebSocket, type WebSocketConnectionCloseEvent } from "./websocket.js";

export interface ReconnectingWebSocketServicesOptions {
  wsUrl: string;
  /** 普通 Web 的 Headless Host 不注册 window-controller；默认 false，消费方回退 zcodeTaskService。 */
  exposeWindowController?: boolean;
  /** 仅独立 Web 本地连接（/api/server-info 声明 managedWorktrees）开启；缺省 false。 */
  exposeManagedWorktreeService?: boolean;
  /** 仅独立 Web 本地连接（/api/server-info 声明 managedWorktrees）开启设备级 worktree 管理；缺省跟随 exposeManagedWorktreeService。 */
  exposeManagedWorktreeInventoryService?: boolean;
  /** 独立 Web 页面级终端 owner 协调；传入后 terminalService 由它接管。 */
  standaloneTerminalOwner?: StandaloneTerminalOwnerClient;
  connectTimeoutMs?: number;
  /**
   * 断线期间收到页面调用时同步触发，让连接控制器跳过退避等待立即重连。
   * 心跳 `ping()` 不会触发它。
   */
  onDemandConnect?: () => void;
}

export interface ReconnectingWebSocketConnectOptions {
  signal?: AbortSignal;
  /** 已完成握手的连接关闭（含超时、传输错误与主动取消）时回调；握手失败只 reject，不回调。 */
  onClose?: (event: WebSocketConnectionCloseEvent) => void;
}

export interface ReconnectingWebSocketServices {
  /** 页面生命周期内引用恒定的服务门面；断线期间调用以 ConnectionClosed 拒绝，重连后自动恢复。 */
  readonly services: IServiceAccessor;
  /** 首次之后每次底层连接替换、事件订阅重绑完成后触发一次，供会话列表/V4 订阅按需轻量 resync。 */
  readonly onDidReconnect: Event<void>;
  /**
   * 仅对当前活跃底层连接发一次轻量 `system.info`；无活跃连接时同步以 ConnectionClosed 拒绝，
   * 不进入重连等待队列、不触发 onDemandConnect，保证心跳探活能如实反映连接死活。
   */
  ping(): Promise<unknown>;
  /** 建立一条新的底层连接；成功时替换旧连接并重绑事件订阅。重试节奏由调用方持有。 */
  connect(options?: ReconnectingWebSocketConnectOptions): Promise<void>;
  dispose(): void;
}

function withTerminalServiceOverride(
  services: RemoteServiceAccess,
  terminalService: IServiceAccessor["terminalService"],
): IServiceAccessor {
  // 不展开 RemoteServiceAccess 实例，保留其原型链、不可枚举属性与 getter/Proxy 行为。
  return new Proxy(services, {
    get(target, property, receiver) {
      if (property === "terminalService") return terminalService;
      return Reflect.get(target, property, receiver);
    },
    getOwnPropertyDescriptor(target, property) {
      if (property === "terminalService") {
        return { configurable: true, enumerable: true, value: terminalService, writable: false };
      }
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
}

/**
 * 在 `zcodeAgentService` 上附加只读传输层元数据。ProxyChannel 会把未知 `onXxx` 当作远程事件、
 * 其余属性当作 RPC 方法，因此必须在外层 Proxy 拦截这两个名字，不能污染远程调用。
 */
function withTransportMetadata(
  services: IServiceAccessor,
  channel: ReconnectingChannelClient,
): IServiceAccessor {
  const agentService = new Proxy(services.zcodeAgentService, {
    get(target, property, receiver) {
      if (property === "getZCodeAgentTransportGeneration") return () => channel.generation;
      if (property === "onTransportReconnected") return channel.onDidReconnect;
      return Reflect.get(target, property, receiver);
    },
    // 调用方用 `in` 判定传输元数据是否存在（ProxyChannel 会把任何属性当 RPC，不能靠读取探测）。
    has(target, property) {
      return (
        property === "getZCodeAgentTransportGeneration" ||
        property === "onTransportReconnected" ||
        Reflect.has(target, property)
      );
    },
  });
  return new Proxy(services, {
    get(target, property, receiver) {
      if (property === "zcodeAgentService") return agentService;
      return Reflect.get(target, property, receiver);
    },
    getOwnPropertyDescriptor(target, property) {
      if (property === "zcodeAgentService") {
        return { configurable: true, enumerable: true, value: agentService, writable: false };
      }
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
}

/**
 * 创建一次、永不替换的 `services` 门面，其底层 ChannelClient 随每次 WebSocket 握手热替换。
 * 因此 Root、设置/广播订阅与各类 store 持有的 `services.xxx` 引用在页面生命周期内恒定。
 */
export function createReconnectingWebSocketServices(
  options: ReconnectingWebSocketServicesOptions,
): ReconnectingWebSocketServices {
  const channel = new ReconnectingChannelClient(
    options.onDemandConnect ? { onDemandConnect: options.onDemandConnect } : {},
  );
  const remote = new RemoteServiceAccess(channel, {
    exposeWindowController: options.exposeWindowController ?? false,
    managedWorktreeService: options.exposeManagedWorktreeService ?? false,
    managedWorktreeInventoryService:
      options.exposeManagedWorktreeInventoryService ??
      options.exposeManagedWorktreeService ??
      false,
  });
  const terminalOwner = options.standaloneTerminalOwner;
  const services = withTransportMetadata(
    terminalOwner ? withTerminalServiceOverride(remote, terminalOwner.service) : remote,
    channel,
  );

  function connect(connectOptions: ReconnectingWebSocketConnectOptions = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      const { signal } = connectOptions;
      const subprotocol = terminalOwner?.getSubprotocol();
      const ws = subprotocol
        ? new WebSocket(options.wsUrl, subprotocol)
        : new WebSocket(options.wsUrl);
      terminalOwner?.trackSocket(ws);
      const protocol = new SocketProtocol(wrapBrowserWebSocket(ws));
      const client = new ChannelClient(protocol);
      let settled = false;
      let closed = false;

      const finish = (event: WebSocketConnectionCloseEvent) => {
        if (closed) return;
        closed = true;
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
        const error = new Error("WebSocket connection closed");
        error.name = "ConnectionClosed";
        terminalOwner?.disconnect(ws);
        // 先摘除并 dispose 底层客户端，在途 RPC 以 ConnectionClosed 拒绝，不带入下一条连接。
        channel.detach(client, error);
        client.dispose(error);
        protocol.dispose();
        ws.close();
        if (settled) connectOptions.onClose?.(event);
        else reject(error);
      };
      const onAbort = () => finish({ code: 1000, reason: "cancelled", wasClean: true });
      const deadline = setTimeout(
        () => finish({ code: 1006, reason: "connect-timeout", wasClean: false }),
        options.connectTimeoutMs ?? 15_000,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      ws.addEventListener("error", () =>
        finish({ code: 1006, reason: "transport-error", wasClean: false }),
      );
      ws.addEventListener("close", (event) =>
        finish({ code: event.code, reason: event.reason, wasClean: event.wasClean }),
      );
      ws.addEventListener("open", () => {
        if (closed) return;
        if (terminalOwner?.isClosed()) {
          ws.close(STANDALONE_TERMINAL_OWNER_CLOSE_CODE);
          finish({
            code: STANDALONE_TERMINAL_OWNER_CLOSE_CODE,
            reason: "terminal-page-closed",
            wasClean: true,
          });
          return;
        }
        clearTimeout(deadline);
        settled = true;
        // 先把新客户端挂到稳定门面并重绑事件订阅，再让终端 owner 对账（对账不阻塞首屏）。
        channel.attach(client);
        terminalOwner?.beginConnect(ws, client);
        resolve();
      });
    });
  }

  return {
    services,
    onDidReconnect: channel.onDidReconnect,
    ping: () => channel.callCurrent("system", "info", []),
    connect,
    dispose: () => channel.dispose(),
  };
}
