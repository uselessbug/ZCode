import {
  Emitter,
  Event,
  type CancellationToken,
  type ChannelClient,
  type IChannel,
  type IChannelClient,
  type IDisposable,
} from "@zcode/rpc";

/** 重连窗口内只读/握手/订阅类调用的默认有界等待时长。 */
const DEFAULT_WAIT_FOR_RECONNECT_MS = 5_000;

/**
 * 重连窗口等待白名单：仅无副作用的纯读取查询、V4 连接握手、V4 订阅与重同步。
 * 方法名以 packages/services/src 中各 Service 接口的真实声明为准。
 * 白名单之外的任何命令（含未来新增的写命令）默认视为有副作用。
 */
const RECONNECT_WAITABLE_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "zcode-agent": new Set([
    // V4 连接握手
    "helloConversationV4",
    "initializeConversationV4",
    // V4 订阅与重同步（幂等，重连后以最新 cursor 重建）
    "subscribeConversationV4",
    "resyncConversationV4",
    "subscribeSessionsIndexV4",
    "resyncSessionsIndexV4",
    // 纯读取查询
    "listSessions",
    "readSession",
    "readSessionMessages",
    "conversationRowsRangeV4",
    "conversationPlansV4",
    "backgroundBashOutputV4",
    "conversationFileChangesV4",
    "queryConversationCommandsV4",
    "getSessionLifecycle",
  ]),
  "zcode-task": new Set([
    "listTasks",
    "listTaskList",
    "listPinnedTaskIds",
    "listPinnedTasks",
    "listActiveTaskIds",
    "listArchivedTasks",
    "getTaskSnapshot",
    "getTaskMeta",
    "getTaskConfigOptions",
    "getTaskModelSelection",
  ]),
  "window-controller": new Set(["listTaskList", "getTaskMeta"]),
  project: new Set(["readDirectory", "readProjects", "readTree"]),
  file: new Set([
    "readdir",
    "stat",
    "checkFilesExist",
    "readTextFile",
    "readFileRange",
    "listWorkspaceFilesLength",
    "listWorkspaceFilesRange",
    "searchWorkspaceFiles",
  ]),
  git: new Set([
    "getRepositorySummary",
    "getWorkspaceRepositoryInfo",
    "getLocalBranches",
    "getCommitGraph",
    "getChanges",
    "getIgnoredPaths",
    "getDiff",
    "getBranchComparison",
    "getIdentity",
  ]),
  setting: new Set(["get", "getUserInstructions"]),
  memory: new Set(["loadMemory", "listProjectMemories", "readProjectMemoryFile"]),
  "model-selection": new Set(["getView"]),
};

/**
 * 断线期间是否允许在有界窗口内等待重连后再执行。
 * 严格白名单：不在名单内的命令一律立即以 ConnectionClosed 拒绝，绝不缓冲、
 * 绝不在新连接上静默重放（重放可能造成重复发送 prompt、重复写终端、误删数据）。
 */
export function isReconnectWaitableCommand(channelName: string, command: string): boolean {
  return RECONNECT_WAITABLE_COMMANDS[channelName]?.has(command) ?? false;
}

export interface ReconnectingChannelClientOptions {
  /**
   * 断线期间收到调用时同步触发，让外层连接控制器跳过退避等待、立即发起重连。
   * 必须幂等且不得抛错依赖；实现内部会吞掉异常。
   */
  onDemandConnect?: () => void;
  /** 重连窗口内只读/握手/订阅调用的最长等待毫秒数；0 表示不等待、立即拒绝。默认 5000。 */
  waitForReconnectMs?: number;
}

interface PendingCall {
  channelName: string;
  command: string;
  arg: unknown;
  cancellationToken: CancellationToken | undefined;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cancelListener: IDisposable | undefined;
}

function createConnectionClosedError(): Error {
  const error = new Error("ChannelClient is not connected");
  error.name = "ConnectionClosed";
  return error;
}

interface ListenSubscription {
  channelName: string;
  event: string;
  arg: unknown;
  listener: (value: unknown) => void;
  /** 绑定在当前底层 ChannelClient 上的事件订阅；未连接或已解绑时为 undefined。 */
  bound?: IDisposable;
  disposed: boolean;
}

/**
 * 可热替换底层 ChannelClient 的稳定 IChannelClient。
 *
 * - RemoteServiceAccess 只需基于它创建一次，页面生命周期内 `services.xxx` 引用恒定；
 * - `detach()` 立即 dispose 当前底层客户端，所有在途 RPC Promise 以 ConnectionClosed 拒绝，不静默挂死；
 * - 未连接时发起的非白名单命令（写/动作命令）直接拒绝，不排队、不缓存、不重放；
 * - 首连之后的重连窗口内，只读/握手/订阅类调用会有界等待下一次 `attach()` 后在新连接上执行，
 *   超时、取消或 dispose 时以 ConnectionClosed 拒绝；
 * - 通过 `listen()` 注册且尚未 dispose 的事件订阅会登记在订阅表里，新底层客户端
 *   `attach()` 后自动重新绑定，并发出一次 `onDidReconnect` 供上层按需轻量 resync。
 */
export class ReconnectingChannelClient implements IChannelClient, IDisposable {
  private current: ChannelClient | undefined;
  private disposed = false;
  private attachedOnce = false;
  private readonly subscriptions = new Set<ListenSubscription>();
  private readonly reconnectEmitter = new Emitter<void>();
  private readonly pending = new Set<PendingCall>();
  private readonly onDemandConnect: (() => void) | undefined;
  private readonly waitForReconnectMs: number;
  private _generation = 0;

  constructor(options: ReconnectingChannelClientOptions = {}) {
    this.onDemandConnect = options.onDemandConnect;
    this.waitForReconnectMs = options.waitForReconnectMs ?? DEFAULT_WAIT_FOR_RECONNECT_MS;
  }

  /** 每次 `attach(client)` 递增的连接代际；上层据此判断握手等连接级状态是否随底层连接换代失效。 */
  get generation(): number {
    return this._generation;
  }

  /** 首次之后每次成功 attach 且订阅重绑完成时触发。 */
  readonly onDidReconnect: Event<void> = this.reconnectEmitter.event;

  get isConnected(): boolean {
    return this.current !== undefined;
  }

  getChannel<T extends IChannel>(channelName: string): T {
    return {
      call: (command: string, arg?: unknown, cancellationToken?: unknown) => {
        const client = this.current;
        if (client) {
          return client
            .getChannel<IChannel>(channelName)
            .call(command, arg, cancellationToken as never);
        }
        if (this.disposed) return Promise.reject(createConnectionClosedError());
        // 任何断线期间的调用都意味着用户/界面需要连接：让外层跳过退避立即重连。
        this.requestConnect();
        if (
          !this.attachedOnce ||
          this.waitForReconnectMs <= 0 ||
          !isReconnectWaitableCommand(channelName, command)
        ) {
          return Promise.reject(createConnectionClosedError());
        }
        return this.waitForClient(
          channelName,
          command,
          arg,
          cancellationToken as CancellationToken | undefined,
        );
      },
      listen: (event: string, arg?: unknown) => this.createEvent(channelName, event, arg),
    } as T;
  }

  /**
   * 仅对当前活跃的底层客户端发起调用；无活跃客户端时同步拒绝，绝不进入重连等待队列、
   * 也不触发 onDemandConnect。供心跳探活使用，避免探活自身被重连窗口吞掉。
   */
  callCurrent(channelName: string, command: string, arg?: unknown): Promise<unknown> {
    const client = this.current;
    if (!client) return Promise.reject(createConnectionClosedError());
    return client.getChannel<IChannel>(channelName).call(command, arg);
  }

  /** 以新建立的底层客户端替换当前客户端，并把仍存活的事件订阅重新绑定上去。 */
  attach(client: ChannelClient): void {
    if (this.disposed) {
      client.dispose();
      return;
    }
    if (this.current && this.current !== client) this.detach();
    this.current = client;
    this._generation += 1;
    for (const subscription of this.subscriptions) this.bind(subscription, client);
    const isReconnect = this.attachedOnce;
    this.attachedOnce = true;
    if (isReconnect) this.reconnectEmitter.fire();
    this.flushPending(client);
  }

  /**
   * 解除当前底层客户端：先释放事件订阅（连接尚存时才能发出取消帧），再 dispose 客户端，
   * 由其拒绝全部在途 RPC。订阅表保留，等待下一次 attach 重绑。
   */
  detach(client?: ChannelClient, reason?: Error): void {
    const target = this.current;
    if (!target || (client && client !== target)) return;
    this.current = undefined;
    for (const subscription of this.subscriptions) {
      subscription.bound?.dispose();
      subscription.bound = undefined;
    }
    target.dispose(reason);
  }

  dispose(): void {
    if (this.disposed) return;
    this.detach();
    this.disposed = true;
    for (const call of Array.from(this.pending))
      this.settlePending(call, createConnectionClosedError());
    this.subscriptions.clear();
    this.reconnectEmitter.dispose();
  }

  private requestConnect(): void {
    try {
      this.onDemandConnect?.();
    } catch {
      // 连接控制器的异常不得影响调用方拿到 ConnectionClosed。
    }
  }

  private waitForClient(
    channelName: string,
    command: string,
    arg: unknown,
    cancellationToken: CancellationToken | undefined,
  ): Promise<unknown> {
    if (cancellationToken?.isCancellationRequested) {
      return Promise.reject(createConnectionClosedError());
    }
    return new Promise<unknown>((resolve, reject) => {
      const call: PendingCall = {
        channelName,
        command,
        arg,
        cancellationToken,
        resolve,
        reject,
        timer: setTimeout(
          () => this.settlePending(call, createConnectionClosedError()),
          this.waitForReconnectMs,
        ),
        cancelListener: undefined,
      };
      call.cancelListener = cancellationToken?.onCancellationRequested(() =>
        this.settlePending(call, createConnectionClosedError()),
      );
      this.pending.add(call);
    });
  }

  /** 拒绝并移除一条等待中的调用；已处理过的调用为 no-op。 */
  private settlePending(call: PendingCall, error: Error): void {
    if (!this.pending.delete(call)) return;
    clearTimeout(call.timer);
    call.cancelListener?.dispose();
    call.reject(error);
  }

  private flushPending(client: ChannelClient): void {
    for (const call of Array.from(this.pending)) {
      if (!this.pending.delete(call)) continue;
      clearTimeout(call.timer);
      call.cancelListener?.dispose();
      try {
        client
          .getChannel<IChannel>(call.channelName)
          .call(call.command, call.arg, call.cancellationToken as never)
          .then(call.resolve, call.reject);
      } catch (error) {
        call.reject(error instanceof Error ? error : createConnectionClosedError());
      }
    }
  }

  private createEvent(channelName: string, event: string, arg: unknown): Event<unknown> {
    return (listener) => {
      const subscription: ListenSubscription = {
        channelName,
        event,
        arg,
        listener,
        disposed: false,
      };
      if (this.disposed) return { dispose() {} };
      this.subscriptions.add(subscription);
      if (this.current) this.bind(subscription, this.current);
      return {
        dispose: () => {
          if (subscription.disposed) return;
          subscription.disposed = true;
          this.subscriptions.delete(subscription);
          subscription.bound?.dispose();
          subscription.bound = undefined;
        },
      };
    };
  }

  private bind(subscription: ListenSubscription, client: ChannelClient): void {
    if (subscription.disposed) return;
    subscription.bound?.dispose();
    const upstream = client
      .getChannel<IChannel>(subscription.channelName)
      .listen<unknown>(subscription.event, subscription.arg);
    subscription.bound = upstream((value) => {
      if (!subscription.disposed && this.current === client) subscription.listener(value);
    });
  }
}
