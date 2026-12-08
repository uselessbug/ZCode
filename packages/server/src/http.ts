/* eslint-disable max-lines -- HTTP、WebSocket 与静态资源路由集中注册，保持同一鉴权顺序。 */
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { resolveServerOsUser } from "@zcode/shared/node";
import * as nodePath from "node:path";
import { basename, extname, resolve } from "node:path";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WebSocket } from "ws";
import {
  Emitter,
  Event,
  VSBuffer,
  SocketProtocol,
  ChannelServer,
  ChannelClient,
  LoggingChannelServer,
  type ISocket,
} from "@zcode/rpc";
import type { TopicResourcePeers } from "@zcode/services/node";
import { TOPIC_RESOURCE_RELAY_CHANNEL } from "@zcode/shared";
import {
  ServiceCollection,
  IZCodeAgentService,
  IZCodeTaskService,
  createZCodeAgentConnectionScope,
  IBotsService,
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
  IProviderProvisioningTargetService,
  ITerminalService,
  IWebPushService,
  WebPushValidationError,
} from "@zcode/services";
import {
  WEB_PUSH_API_CONFIG_PATH,
  WEB_PUSH_API_SUBSCRIPTIONS_PATH,
  WEB_PUSH_API_UNSUBSCRIBE_PATH,
  WEB_PUSH_MANIFEST_PATH,
  WEB_PUSH_SERVICE_WORKER_PATH,
  webPushSubscribeRequestSchema,
  webPushUnsubscribeRequestSchema,
} from "@zcode/shared/web-push";
import {
  botProviders,
  formatLogPrefix,
  generateTraceId,
  serverRemoteInfoOutputSchema,
  SERVER_REMOTE_PROTOCOL_VERSION,
  STANDALONE_TERMINAL_OWNER_CLOSE_API_PATH,
  STANDALONE_TERMINAL_OWNER_CLOSE_CODE,
  STANDALONE_TERMINAL_OWNER_SUBPROTOCOL,
  STANDALONE_TERMINAL_OWNER_SUBPROTOCOL_PREFIX,
  ZCODE_RPC_HOST_CAPABILITY_HEADER,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_VERSION,
  type BotProvider,
  type ServerRemoteInfo,
  type ServerRemoteWorkspaceInfo,
} from "@zcode/shared";
import {
  createStandaloneTerminalOwners,
  createTerminalScope,
  SourceServerWorkspaceIdentityChannelServer,
  type StandaloneTerminalConnectionLease,
  type StandaloneTerminalOwnerBindRequest,
  type StandaloneTerminalOwners,
  type SourceServerWorkspaceIdentityMapper,
} from "@zcode/services/node";
import { createHostCapabilityStore } from "./hostCapability.js";

function wrapWebSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    onData.fire(VSBuffer.wrap(new Uint8Array(buf)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === ws.OPEN) {
        ws.send(buffer.buffer);
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("zcode-server:http", process.pid), ...args);

const STANDALONE_TERMINAL_WS_PING_INTERVAL_MS = 15_000;
const STANDALONE_TERMINAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function parseStandaloneTerminalOwnerSubprotocol(
  headerValue: string | undefined,
): StandaloneTerminalOwnerBindRequest | { kind: "none" } | { kind: "invalid" } {
  if (headerValue === undefined) {
    return { kind: "none" };
  }
  const protocols = headerValue
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (protocols.length !== 1) {
    return { kind: "invalid" };
  }
  const protocol = protocols[0];
  if (protocol === STANDALONE_TERMINAL_OWNER_SUBPROTOCOL) {
    return { kind: "fresh" };
  }
  if (!protocol?.startsWith(STANDALONE_TERMINAL_OWNER_SUBPROTOCOL_PREFIX)) {
    return { kind: "invalid" };
  }
  const resumeToken = protocol.slice(STANDALONE_TERMINAL_OWNER_SUBPROTOCOL_PREFIX.length);
  if (!STANDALONE_TERMINAL_TOKEN_PATTERN.test(resumeToken)) {
    return { kind: "invalid" };
  }
  return { kind: "resume", resumeToken };
}

function setupChannelServer(
  ws: WebSocket,
  services: ServiceCollection,
  clientMode: "desktop-continuous" | "web-remote-replayable",
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper,
  resourcePeers?: TopicResourcePeers,
  localHostMode = false,
  standaloneTerminalOwner?: {
    owners: StandaloneTerminalOwners;
    request: StandaloneTerminalOwnerBindRequest;
  },
) {
  const socket = wrapWebSocket(ws);
  const protocol = new SocketProtocol(socket);
  const rawServer = new ChannelServer(protocol, "server");
  // 用日志中间件包装，统一记录所有 RPC 调用
  const loggedServer = new LoggingChannelServer(rawServer, log);
  const server = workspaceIdentityMapper
    ? new SourceServerWorkspaceIdentityChannelServer(loggedServer, workspaceIdentityMapper)
    : loggedServer;
  const agentService = services.getOptional(IZCodeAgentService);
  const reverseClient =
    clientMode === "desktop-continuous" && resourcePeers ? new ChannelClient(protocol) : undefined;
  const peer = reverseClient
    ? resourcePeers?.attach(reverseClient.getChannel(TOPIC_RESOURCE_RELAY_CHANNEL))
    : undefined;
  const connectionScope = agentService
    ? createZCodeAgentConnectionScope(peer ? peer.wrapAgent(agentService) : agentService, {
        connectionId: `server-ws-${randomUUID()}`,
        clientMode,
        role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
      })
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    overrides.set(IZCodeAgentService.channelName, connectionScope.service);
  }
  // Provisioning 携带跨 Environment 凭据，只允许 Desktop trusted host 使用；普通 Web
  // remote/replayable 客户端即使知道频道名，也不能获得 target 写入接口。
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(IProviderProvisioningTargetService)
  ) {
    overrides.set(IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning 仅支持受信 Desktop Host");
      },
    });
  }
  // 受管 worktree 仅在受信 Desktop Host 或启用本地独立 Web 宿主时暴露；
  // 普通远控终端客户端一律拒绝 worktree.local-only。
  if (clientMode !== "desktop-continuous" && !localHostMode) {
    const rejectLocalOnly = async (): Promise<never> => {
      throw new Error("worktree.local-only");
    };
    if (services.getOptional(IManagedWorktreeService)) {
      const disabledManagedWorktreeService: IManagedWorktreeService = {
        startNewTask: rejectLocalOnly,
        forkToWorktree: rejectLocalOnly,
        retryCreation: rejectLocalOnly,
        continueWithoutWorktree: rejectLocalOnly,
        dismissCreation: rejectLocalOnly,
        listCreations: rejectLocalOnly,
        onDidChangeCreations: Event.None,
        onDidSettleCreation: Event.None,
        listStartRefs: rejectLocalOnly,
        isWorktreeAvailable: rejectLocalOnly,
        supportsWorktreeCwd: rejectLocalOnly,
      };
      overrides.set(IManagedWorktreeService.channelName, disabledManagedWorktreeService);
    }
    if (services.getOptional(IManagedWorktreeInventoryService)) {
      const disabledManagedWorktreeInventoryService: IManagedWorktreeInventoryService = {
        listWorktrees: rejectLocalOnly,
        measureWorktree: rejectLocalOnly,
        removeWorktree: rejectLocalOnly,
        pruneWorktrees: rejectLocalOnly,
        onDidChangeWorktrees: Event.None,
      };
      overrides.set(
        IManagedWorktreeInventoryService.channelName,
        disabledManagedWorktreeInventoryService,
      );
    }
  }
  if (services.getOptional(IWebPushService)) {
    // Web Push 管理只走同源鉴权 HTTP API，不允许 WebSocket RPC 触发内部推送或关闭服务。
    overrides.set(IWebPushService.channelName, {});
  }
  let lease: StandaloneTerminalConnectionLease | undefined;
  let legacyTerminalScope: ReturnType<typeof createTerminalScope> | undefined;
  if (clientMode === "web-remote-replayable") {
    const terminalService = services.getOptional(ITerminalService);
    if (terminalService) {
      if (standaloneTerminalOwner) {
        lease = standaloneTerminalOwner.owners.bind(
          standaloneTerminalOwner.request,
          terminalService,
          () => {
            // 同页新连接已接管或显式结束该作用域，立即中止旧/半开 socket 释放 RPC 资源。
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          },
        );
        overrides.set(ITerminalService.channelName, lease.service);
      } else {
        // 旧客户端或未带页面 owner 子协议的 /ws 连接按 attachment 生命周期隔离并随断线回收 PTY。
        legacyTerminalScope = createTerminalScope(terminalService, (error) => {
          log("failed to dispose attachment terminal scope", error);
        });
        overrides.set(ITerminalService.channelName, legacyTerminalScope.service);
      }
    }
  }
  services.exposeOnChannelServer(server, overrides);
  if (legacyTerminalScope && ws.readyState === ws.CLOSED) {
    legacyTerminalScope.dispose();
  }
  let stopStandalonePing: (() => void) | undefined;
  if (lease) {
    let isAlive = true;
    const onPong = () => {
      isAlive = true;
    };
    const onMessage = () => {
      isAlive = true;
    };
    ws.on("pong", onPong);
    ws.on("message", onMessage);
    const pingTimer = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return;
      if (!isAlive) {
        ws.terminate();
        return;
      }
      isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, STANDALONE_TERMINAL_WS_PING_INTERVAL_MS);
    pingTimer.unref?.();

    let finalized = false;
    const finalizeLease = (code?: number) => {
      if (finalized) return;
      finalized = true;
      clearInterval(pingTimer);
      ws.off("pong", onPong);
      ws.off("message", onMessage);
      lease.release({
        explicitEnd: code === STANDALONE_TERMINAL_OWNER_CLOSE_CODE,
      });
    };
    stopStandalonePing = () => {
      clearInterval(pingTimer);
      ws.off("pong", onPong);
      ws.off("message", onMessage);
    };

    if (ws.readyState === ws.CLOSED) {
      finalizeLease();
    } else {
      ws.once("close", (code) => {
        finalizeLease(code);
      });
    }
  }
  socket.onClose(() => {
    stopStandalonePing?.();
    legacyTerminalScope?.dispose();
    peer?.dispose();
    reverseClient?.dispose();
    void connectionScope?.dispose();
    rawServer.dispose();
  });
}

export interface HttpServerOptions {
  topicResourcePeers?: TopicResourcePeers;
  serverId?: string;
  virtualProjects?: boolean;
  localHostMode?: boolean;
  migrationFailedPathCount?: number;
  workspaceIdentityMapper?: SourceServerWorkspaceIdentityMapper;
  name?: string;
  host?: string;
  authRequired?: boolean;
  authToken?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function resolveHttpServerId(options: HttpServerOptions = {}): string {
  return (
    options.serverId?.trim() || readTrimmedEnv("ZCODE_SERVER_ID") || hostname() || "zcode-server"
  );
}

function resolveServerWorkspaces(options: HttpServerOptions): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("ZCODE_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
    },
  ];
}

function createServerInfo(options: HttpServerOptions): ServerRemoteInfo {
  return serverRemoteInfoOutputSchema.parse({
    serverId: resolveHttpServerId(options),
    ...(options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("ZCODE_SERVER_NAME") }
      : {}),
    version: ZCODE_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: options.authRequired ?? Boolean(readTrimmedEnv("ZCODE_SERVER_TOKEN")),
    workspaces: resolveServerWorkspaces(options),
    compatibility: ZCODE_COMPATIBILITY_MANIFEST,
    migration: { failedPathCount: options.migrationFailedPathCount ?? 0 },
    identity: { osUser: resolveServerOsUser(), hostname: hostname() },
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
      ...(options.virtualProjects ? { virtualProjects: true } : {}),
      ...(options.localHostMode ? { managedWorktrees: true, standaloneTerminalOwners: true } : {}),
      processResourceTelemetry: true,
      remoteConversationTelemetry: true,
    },
  });
}

const zcodeLiteTokenCookieName = "zcode_lite_token";

const staticMimeTypes: Record<string, string> = {
  ".bcmap": "application/octet-stream",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function isHttpsRequest(c: Context): boolean {
  const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwardedProto) {
    return forwardedProto === "https";
  }
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

function hasValidBearerToken(c: Context, authToken?: string): boolean {
  const authorization = c.req.header("authorization")?.trim();
  if (!authorization?.startsWith("Bearer ")) {
    return false;
  }
  const presented = authorization.slice("Bearer ".length).trim();
  if (!presented) {
    return false;
  }
  return authToken ? presented === authToken : true;
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase();
  return (
    normalized === "::1" ||
    normalized === "127.0.0.1" ||
    normalized.startsWith("127.") ||
    normalized === "::ffff:127.0.0.1" ||
    normalized.startsWith("::ffff:127.")
  );
}

function isLocalNonBrowserWakeRequest(
  c: Context,
  authToken?: string,
): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  if (c.req.header("cookie") !== undefined) {
    return { ok: false, status: 403, error: "Cookie authentication is not allowed" };
  }
  if (c.req.header("origin") !== undefined) {
    return { ok: false, status: 403, error: "Browser origin header is not allowed" };
  }
  if (c.req.header("x-forwarded-for") !== undefined || c.req.header("forwarded") !== undefined) {
    return { ok: false, status: 403, error: "Forwarded requests are not allowed" };
  }
  const remoteAddress = (
    c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  )?.incoming?.socket?.remoteAddress;
  if (remoteAddress !== undefined && !isLoopbackRemoteAddress(remoteAddress)) {
    return { ok: false, status: 403, error: "Loopback request required" };
  }
  if (authToken && !hasValidBearerToken(c, authToken)) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  return { ok: true };
}

function hasValidLiteToken(c: Context, token: string): boolean {
  if (hasValidBearerToken(c, token)) {
    return true;
  }
  const url = new URL(c.req.url);
  if (url.searchParams.get("token") === token) {
    const secureSuffix = isHttpsRequest(c) ? "; Secure" : "";
    c.header(
      "Set-Cookie",
      `${zcodeLiteTokenCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secureSuffix}`,
    );
    return true;
  }
  return parseCookieHeader(c.req.header("cookie")).get(zcodeLiteTokenCookieName) === token;
}

function normalizePathname(pathname: string): string {
  return decodeURIComponent(pathname).replace(/\/+/g, "/");
}

function isTokenProtectedPath(pathname: string): boolean {
  return pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/");
}

const NON_FALLBACK_STATIC_PREFIXES = ["/assets/", "/pdfjs/", "/material-icons/"] as const;

function isStaticFallbackAllowed(pathname: string): boolean {
  let normalizedPathname: string;
  try {
    normalizedPathname = normalizePathname(pathname);
  } catch {
    return false;
  }
  for (const candidate of new Set([pathname, normalizedPathname])) {
    if (candidate === WEB_PUSH_SERVICE_WORKER_PATH || candidate === WEB_PUSH_MANIFEST_PATH) {
      return false;
    }
    if (
      NON_FALLBACK_STATIC_PREFIXES.some(
        (prefix) => candidate === prefix.slice(0, -1) || candidate.startsWith(prefix),
      )
    ) {
      return false;
    }
    if (isTokenProtectedPath(candidate)) {
      return false;
    }
  }
  return true;
}

function isNoCacheStaticAsset(filePath: string): boolean {
  const fileName = basename(filePath);
  return (
    fileName === "index.html" ||
    fileName === basename(WEB_PUSH_SERVICE_WORKER_PATH) ||
    fileName === basename(WEB_PUSH_MANIFEST_PATH)
  );
}

function isSameOriginRequest(
  c: Context,
  options?: {
    authToken?: string;
    requireOriginWhenCookiePresent?: boolean;
  },
): boolean {
  const originHeader = c.req.header("origin")?.trim();
  if (!originHeader) {
    const hasCookie = c.req.header("cookie") !== undefined;
    if (hasCookie && options?.requireOriginWhenCookiePresent !== false) {
      return false;
    }
    if (options?.authToken) {
      return hasValidBearerToken(c, options.authToken);
    }
    return true;
  }
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (
    (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") ||
    originUrl.username ||
    originUrl.password
  ) {
    return false;
  }
  const reqUrl = new URL(c.req.url);
  const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  let effectiveProtocol: "http:" | "https:";
  if (forwardedProto) {
    if (forwardedProto !== "http" && forwardedProto !== "https") {
      return false;
    }
    effectiveProtocol = `${forwardedProto}:`;
  } else if (reqUrl.protocol === "http:" || reqUrl.protocol === "https:") {
    effectiveProtocol = reqUrl.protocol;
  } else {
    return false;
  }
  if (originUrl.protocol !== effectiveProtocol) {
    return false;
  }
  const rawHost = c.req.header("host")?.trim() || reqUrl.host;
  if (!rawHost || /[\s/@?#]/.test(rawHost)) {
    return false;
  }
  let hostUrl: URL;
  try {
    hostUrl = new URL(`${effectiveProtocol}//${rawHost}`);
  } catch {
    return false;
  }
  if (hostUrl.username || hostUrl.password) {
    return false;
  }
  return (
    originUrl.hostname.toLowerCase() === hostUrl.hostname.toLowerCase() &&
    originUrl.port === hostUrl.port
  );
}

// 盘符路径（"Z:/x"、"Z:\x"、"Z:x"）在 Windows 的 path.resolve 下会被当作绝对/盘符相对
// 路径解析到另一块盘（含 subst 虚拟盘与映射的网络盘），一律拒绝，不做静态资源解析。
const DRIVE_QUALIFIED_PATH_PATTERN = /^[a-zA-Z]:/;

export function isPathDriveQualified(pathname: string): boolean {
  return DRIVE_QUALIFIED_PATH_PATTERN.test(pathname);
}

// pathApi 可注入便于跨平台测试。Windows 跨盘时 path.relative 返回的是绝对路径（如
// "Z:\marker.txt"），不以 ".." 开头，曾因此被误判为「在静态根内」导致越盘读取；
// relative 结果为绝对路径的一律视为越界，posix 语义不受影响。
export function isInsideDirectory(
  root: string,
  candidate: string,
  pathApi: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath,
): boolean {
  const diff = pathApi.relative(root, candidate);
  if (pathApi.isAbsolute(diff)) return false;
  return diff === "" || (!diff.startsWith("..") && !diff.includes(`..${pathApi.sep}`));
}

async function resolveStaticFile(
  staticRoot: string,
  pathname: string,
  spaFallback: boolean,
): Promise<string | null> {
  const root = resolve(staticRoot);
  const normalizedPathname = pathname === "/" ? "/index.html" : pathname;
  let relativePath: string;
  try {
    relativePath = decodeURIComponent(normalizedPathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
  // 盘符路径必须在 resolve 之前拦截（含 %3A 解码后的形式），否则 Windows 上会解析到
  // 静态根所在盘之外的路径；直接 404，也不进入 SPA fallback。
  if (isPathDriveQualified(relativePath)) {
    return null;
  }
  let candidate = resolve(root, relativePath);
  if (!isInsideDirectory(root, candidate)) {
    return null;
  }

  try {
    const candidateStat = await stat(candidate);
    if (candidateStat.isDirectory()) {
      candidate = resolve(candidate, "index.html");
      if (!isInsideDirectory(root, candidate)) {
        return null;
      }
      const indexStat = await stat(candidate);
      return indexStat.isFile() ? candidate : null;
    }
    if (candidateStat.isFile()) {
      return candidate;
    }
  } catch {
    // 静态资源未命中时再进入 SPA fallback，保留真实文件错误的 404 语义。
  }

  if (!spaFallback || !isStaticFallbackAllowed(pathname)) {
    return null;
  }
  const indexFile = resolve(root, "index.html");
  try {
    const indexStat = await stat(indexFile);
    return indexStat.isFile() ? indexFile : null;
  } catch {
    return null;
  }
}

function staticContentType(filePath: string): string {
  return staticMimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function createHttpServer(
  services: ServiceCollection,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const hostCapabilities = createHostCapabilityStore();
  const standaloneTerminalOwners = createStandaloneTerminalOwners({
    onCleanupError: (error) => {
      log("failed to dispose standalone terminal owner", error);
    },
  });

  const authToken = options.authToken?.trim();
  if (authToken) {
    app.use("*", async (c, next) => {
      const pathname = new URL(c.req.url).pathname;
      let normalizedPathname: string;
      try {
        normalizedPathname = normalizePathname(pathname);
      } catch (error) {
        if (error instanceof URIError) {
          return c.json({ error: "Invalid request path" }, 400);
        }
        throw error;
      }
      const protectedPath =
        isTokenProtectedPath(pathname) || isTokenProtectedPath(normalizedPathname);
      const validToken = hasValidLiteToken(c, authToken);
      if (!protectedPath || validToken) {
        await next();
        return;
      }
      return c.json({ error: "Unauthorized" }, 401);
    });
  }

  app.get("/api/server-info", (c) => c.json(createServerInfo(options)));
  app.post("/api/rpc-host-capability", (c) => {
    if (authToken && !hasValidLiteToken(c, authToken)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return c.json(hostCapabilities.issue());
  });

  // 普通 `/ws` 永远是 terminal-client；无论是否携带 standalone terminal 子协议，
  // 都在最开头统一执行同源校验堵住 CSWSH。
  app.use("/ws", async (c, next) => {
    if (!isSameOriginRequest(c, { authToken, requireOriginWhenCookiePresent: true })) {
      return c.json({ error: "Forbidden cross-origin WebSocket request" }, 403);
    }
    const subprotocol = parseStandaloneTerminalOwnerSubprotocol(
      c.req.header("sec-websocket-protocol"),
    );
    if (subprotocol.kind === "none") {
      await next();
      return;
    }
    if (subprotocol.kind === "invalid") {
      return c.json({ error: "Invalid WebSocket subprotocol" }, 400);
    }
    if (!options.localHostMode) {
      return c.json({ error: "Standalone terminal owners are disabled" }, 403);
    }
    await next();
  });
  app.get(
    "/ws",
    upgradeWebSocket((c) => {
      const subprotocol = parseStandaloneTerminalOwnerSubprotocol(
        c.req.header("sec-websocket-protocol"),
      );
      const standaloneTerminalOwnerRequest =
        subprotocol.kind === "fresh" || subprotocol.kind === "resume" ? subprotocol : undefined;
      return {
        onOpen(_event, ws) {
          setupChannelServer(
            ws.raw as WebSocket,
            services,
            "web-remote-replayable",
            options.workspaceIdentityMapper,
            undefined,
            Boolean(options.localHostMode),
            standaloneTerminalOwnerRequest
              ? {
                  owners: standaloneTerminalOwners,
                  request: standaloneTerminalOwnerRequest,
                }
              : undefined,
          );
        },
      };
    }),
  );

  app.post(STANDALONE_TERMINAL_OWNER_CLOSE_API_PATH, async (c) => {
    if (!options.localHostMode) {
      return c.json({ error: "Standalone terminal owners are disabled" }, 403);
    }
    if (!isSameOriginRequest(c, { authToken, requireOriginWhenCookiePresent: true })) {
      return c.json({ error: "Forbidden cross-origin request" }, 403);
    }
    const rawBody = (await c.req.json().catch(() => null)) as { resumeToken?: unknown } | null;
    const resumeToken = typeof rawBody?.resumeToken === "string" ? rawBody.resumeToken.trim() : "";
    if (!STANDALONE_TERMINAL_TOKEN_PATTERN.test(resumeToken)) {
      return c.json({ error: "Invalid terminal owner resume token" }, 400);
    }
    standaloneTerminalOwners.disposeByToken(resumeToken);
    return c.json({ ok: true }, 200);
  });

  const upgradeTrustedHostWebSocket = upgradeWebSocket(() => ({
    onOpen(_event, ws) {
      setupChannelServer(
        ws.raw as WebSocket,
        services,
        "desktop-continuous",
        options.workspaceIdentityMapper,
        options.topicResourcePeers,
        Boolean(options.localHostMode),
      );
    },
  }));
  app.use("/ws/host", async (c, next) => {
    const capability = c.req.header(ZCODE_RPC_HOST_CAPABILITY_HEADER);
    if (!hostCapabilities.consume(capability)) {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  const handleBotCallback = async (c: Context) => {
    const provider = c.req.param("provider") as BotProvider;
    if (!botProviders.includes(provider)) {
      return c.json({ error: `Unsupported provider: ${provider}` }, 400);
    }
    if (provider !== "webhook") {
      return c.json({ error: `Provider ${provider} does not support HTTP callbacks.` }, 400);
    }
    const botsService = services.getOptional(IBotsService);
    if (!botsService) {
      return c.json({ error: "Bots service is not available." }, 503);
    }
    const rawBodyText = await c.req.text().catch(() => "");
    let rawBody: unknown = {};
    if (rawBodyText) {
      try {
        rawBody = JSON.parse(rawBodyText) as unknown;
      } catch {
        rawBody = { payload: rawBodyText };
      }
    }
    const webhookSecret = c.req.header("x-zcode-bot-secret");
    const botId = c.req.param("botId");
    const result = await botsService.handleProviderCallbackResponse(provider, {
      ...(typeof rawBody === "object" && rawBody !== null ? rawBody : { payload: rawBody }),
      rawBody: rawBodyText,
      ...(botId ? { botId } : {}),
      ...(webhookSecret ? { webhookSecret } : {}),
    });
    const responseBody = result.responseBody ?? { ok: result.ok, replies: result.replies };
    if (result.status === 400) {
      return c.json(responseBody, 400);
    }
    if (result.status === 401) {
      return c.json(responseBody, 401);
    }
    if (result.status === 503) {
      // Bugfix：Bot 业务失败必须把可重试状态透传给 HTTP provider；返回 200 会让
      // webhook/网关误以为消息已消费，效果与提前提交 Telegram offset 相同。
      return c.json(responseBody, 503);
    }
    return c.json(responseBody, 200);
  };

  app.post("/api/bots/:provider", handleBotCallback);
  app.post("/api/bots/:provider/:botId", handleBotCallback);

  app.get(WEB_PUSH_API_CONFIG_PATH, async (c) => {
    const webPushService = services.getOptional(IWebPushService);
    if (!webPushService) {
      return c.json({ enabled: false, vapidPublicKey: null }, 200);
    }
    return c.json(await webPushService.getConfig(), 200);
  });

  app.post(WEB_PUSH_API_SUBSCRIPTIONS_PATH, async (c) => {
    if (!isSameOriginRequest(c, { authToken, requireOriginWhenCookiePresent: true })) {
      return c.json({ error: "Forbidden cross-origin request" }, 403);
    }
    const webPushService = services.getOptional(IWebPushService);
    if (!webPushService) {
      return c.json({ error: "Web push service is not available." }, 503);
    }
    const rawBody = await c.req.json().catch(() => null);
    const parsed = webPushSubscribeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid push subscription request", issues: parsed.error.flatten() },
        400,
      );
    }
    try {
      const result = await webPushService.upsertSubscription(parsed.data);
      return c.json(result, 200);
    } catch (error) {
      if (error instanceof WebPushValidationError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  app.post(WEB_PUSH_API_UNSUBSCRIBE_PATH, async (c) => {
    if (!isSameOriginRequest(c, { authToken, requireOriginWhenCookiePresent: true })) {
      return c.json({ error: "Forbidden cross-origin request" }, 403);
    }
    const webPushService = services.getOptional(IWebPushService);
    if (!webPushService) {
      return c.json({ error: "Web push service is not available." }, 503);
    }
    const rawBody = await c.req.json().catch(() => null);
    const parsed = webPushUnsubscribeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid push unsubscribe request", issues: parsed.error.flatten() },
        400,
      );
    }
    return c.json(await webPushService.removeSubscription(parsed.data.endpoint), 200);
  });

  app.post("/api/standalone-session-wake", async (c) => {
    const authCheck = isLocalNonBrowserWakeRequest(c, authToken);
    if (!authCheck.ok) {
      return c.json({ error: authCheck.error }, authCheck.status);
    }
    const rawBody = (await c.req.json().catch(() => null)) as {
      taskId?: unknown;
      workspacePath?: unknown;
      content?: unknown;
    } | null;
    const taskId = typeof rawBody?.taskId === "string" ? rawBody.taskId.trim() : "";
    const workspacePath =
      typeof rawBody?.workspacePath === "string" ? rawBody.workspacePath.trim() : "";
    const content = typeof rawBody?.content === "string" ? rawBody.content : "";
    if (!taskId || !workspacePath || !content.trim()) {
      return c.json({ error: "Invalid wake request" }, 400);
    }
    const taskService = services.getOptional(IZCodeTaskService);
    if (!taskService) {
      return c.json({ error: "Task service is not available." }, 503);
    }
    await taskService.resumeTask({ taskId, workspacePath });
    await taskService.sendPrompt({
      taskId,
      traceId: generateTraceId(taskId),
      content,
    });
    return c.json({ ok: true }, 200);
  });

  // Bug 原因：旧 `/api/connect-remote` + `/ws/remote/:id` 会在 Server 内另起临时 stdio
  // runtime，绕过 R3 的 Window Host → Source Server attachment 主链；两个入口必须一起不可达。

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, options.spaFallback ?? true);
      if (!filePath) {
        return c.notFound();
      }
      return c.body(await readFile(filePath), 200, {
        "Cache-Control": isNoCacheStaticAsset(filePath)
          ? "no-cache"
          : "public, max-age=31536000, immutable",
        "Content-Type": staticContentType(filePath),
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: options.host, port }, () => {
    const address = server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    const listenHost = options.host?.trim() || "localhost";
    log(`http://${listenHost}:${listenPort}`);
  });

  injectWebSocket(server);
  server.on("close", () => {
    standaloneTerminalOwners.disposeAll();
  });

  return server;
}
