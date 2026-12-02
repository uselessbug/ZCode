// 每个 RPC service proxy 在每一代底层传输上各做一次 hello/clientHello，所有
// conversation/sessions-index transport 共享该 Promise，避免并发首订阅重复握手。
// 独立 Web 的 service proxy 页面生命周期内恒定，但底层 WebSocket 会换代；服务端按连接记录握手，
// 因此缓存必须带传输代际，换代后立即失效，否则新连接上会报 fault.connection.handshakeRequired。
import type { IZCodeAgentService } from "@zcode/services";
import {
  V4_WIRE_PROTOCOL_VERSION,
  helloMessageSchema,
  hostSupportsWorkflowRunDeltas,
  type ClientHello,
  type HelloMessage,
} from "@zcode/shared/zcode-protocol-v4";
import { getV4ClientId } from "@/v4/commandFactory.js";

type AgentV4HandshakeService = Pick<
  IZCodeAgentService,
  "helloConversationV4" | "initializeConversationV4"
>;

const handshakes = new WeakMap<object, { generation: number; promise: Promise<HelloMessage> }>();

// ProxyChannel 会把任何未知属性当作 RPC 方法/远程事件；只有显式声明（`in`）了传输元数据的
// service（独立 Web 的重连门面）才读取，避免在桌面/远程 proxy 上发出无意义的远程调用。
function readTransportGeneration(service: AgentV4HandshakeService): number {
  if (!("getZCodeAgentTransportGeneration" in service)) return 0;
  const reader = (service as { getZCodeAgentTransportGeneration?: () => number })
    .getZCodeAgentTransportGeneration;
  const generation = typeof reader === "function" ? reader.call(service) : 0;
  return typeof generation === "number" ? generation : 0;
}

/**
 * 订阅底层传输换代（WebSocket 重连）通知；service 未声明该元数据时返回 null。
 * 仅独立 Web 的重连门面提供，桌面/远程 proxy 不会发出任何远程订阅。
 */
export function subscribeAgentV4TransportReconnected(
  service: object,
  listener: () => void,
): { dispose(): void } | null {
  if (!("onTransportReconnected" in service)) return null;
  const event = (
    service as {
      onTransportReconnected?: (listener: () => void) => { dispose(): void };
    }
  ).onTransportReconnected;
  return typeof event === "function" ? event(listener) : null;
}

/** 丢弃该 service 已缓存的握手，下一次 ensure 会在当前连接上重新 hello + clientHello。 */
export function invalidateAgentV4ConnectionHandshake(service: AgentV4HandshakeService): void {
  handshakes.delete(service as object);
}

function isHandshakeRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("fault.connection.handshakeRequired") ||
    message.includes("fault.connection.helloRequired")
  );
}

/**
 * 执行 `fn`；若服务端因连接未握手而拒绝，清掉缓存重新握手后重试一次。
 * 只重试握手类拒绝，其他错误原样抛出。
 */
export async function withAgentV4HandshakeRetry<T>(
  service: AgentV4HandshakeService,
  ensureHandshake: () => Promise<unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!isHandshakeRequiredError(error)) throw error;
    invalidateAgentV4ConnectionHandshake(service);
    await ensureHandshake();
    return fn();
  }
}

export function ensureAgentV4ConnectionHandshake(
  service: AgentV4HandshakeService,
): Promise<HelloMessage> {
  const key = service as object;
  const generation = readTransportGeneration(service);
  const existing = handshakes.get(key);
  if (existing && existing.generation === generation) return existing.promise;

  const handshake = (async () => {
    const hello = helloMessageSchema.parse(await service.helloConversationV4());
    // `workflowRunDeltas` 的声明是**单向**的：只有 Host 先在 hello 里宣告，客户端才能回声明。
    // clientHello 的 capabilities 是 `.strict()` 的，向老 Host 发一个它不认识的键会让整条
    // clientHello 解析失败、连接握不上手——这不是降级，是整个会话面板打不开。
    const capabilities: NonNullable<ClientHello["capabilities"]> = {
      workspaceHookReviewUi: true,
      ...(hello.capabilities.pluginDiscovery === true ? { pluginDiscoveryUi: true } : {}),
      ...(hello.capabilities.historyFirst === true ? { historyFirst: true } : {}),
      ...(hostSupportsWorkflowRunDeltas(hello.capabilities) ? { workflowRunDeltas: true } : {}),
    };
    await service.initializeConversationV4({
      kind: "clientHello",
      protocolVersion: V4_WIRE_PROTOCOL_VERSION,
      // handshake 与 commandFactory 曾各生成一套页面 clientId，facade
      // 无法验证 command envelope 是否属于已绑定客户端。统一复用持久化 V4 clientId。
      clientId: getV4ClientId(),
      clientKind: hello.clientMode === "desktop-continuous" ? "desktop" : "web",
      appVersion: "unknown",
      capabilities,
    });
    return hello;
  })();
  const entry = { generation, promise: handshake };
  handshakes.set(key, entry);
  void handshake.catch(() => {
    if (handshakes.get(key) === entry) handshakes.delete(key);
  });
  return handshake;
}
