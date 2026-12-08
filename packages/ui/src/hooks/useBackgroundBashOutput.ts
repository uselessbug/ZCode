import { useCallback, useEffect, useRef, useState } from "react";
import type { BackgroundBashOutput, BackgroundBashOutputResult } from "@zcode/shared";
import { useZCodeAgentService } from "@/hooks/useZCodeAgentService.js";
import {
  ensureAgentV4ConnectionHandshake,
  subscribeAgentV4TransportReconnected,
  withAgentV4HandshakeRetry,
} from "@/v4/agentV4ConnectionHandshake.js";
import { logger } from "@/logger.js";

export interface BackgroundBashOutputTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
  workId: string;
}

export function useBackgroundBashOutput(target: BackgroundBashOutputTarget, visible: boolean) {
  const { workspacePath, workspaceIdentity, remoteSessionId, sessionId, workId } = target;
  const service = useZCodeAgentService(workspacePath, remoteSessionId, workspaceIdentity);
  const [latest, setLatest] = useState<BackgroundBashOutput | null>(null);
  const [frozen, setFrozen] = useState<BackgroundBashOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<string | null>(null);
  errorRef.current = error;
  const [revision, setRevision] = useState(0);
  const inFlight = useRef<Promise<BackgroundBashOutputResult> | null>(null);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    setLatest(null);
    setFrozen(null);
    setError(null);
  }, [workspacePath, workspaceIdentity, remoteSessionId, sessionId, workId]);

  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      // 隐藏后重新打开时，旧请求仍可能在途；等其结束，但绝不应用旧响应。
      if (inFlight.current) await inFlight.current.catch(() => undefined);
      if (disposed) return;
      // 弱网重连后新连接尚未握手时服务端会以 handshakeRequired 拒绝：清缓存重握手并重试一次。
      const ensureHandshake = () => ensureAgentV4ConnectionHandshake(service);
      const request = (async () => {
        await ensureHandshake();
        return withAgentV4HandshakeRetry(service, ensureHandshake, () =>
          service.backgroundBashOutputV4({
            workspacePath,
            workspaceIdentity,
            remoteSessionId,
            sessionId,
            workId,
          }),
        );
      })();
      inFlight.current = request;
      try {
        const result = await request;
        if (disposed) return;
        if (result.kind !== "output") {
          setError(result.kind);
          return;
        }
        setLatest(result);
        setError(null);
        if (result.status === "running") timer = setTimeout(() => void poll(), 1000);
      } catch (cause) {
        if (!disposed) {
          logger.debug("Background Bash output query failed", { workId, cause });
          setError("query_failed");
        }
      } finally {
        if (inFlight.current === request) inFlight.current = null;
      }
    };
    void poll();
    // 断线期间查询失败会停在 query_failed 且不再轮询；底层传输重连后清除错误并恢复轮询，
    // 无需用户手动刷新。仅在 query_failed 时响应，健康轮询不被重复打断。
    const reconnectSubscription = subscribeAgentV4TransportReconnected(service, () => {
      if (disposed || errorRef.current !== "query_failed") return;
      setError(null);
      refresh();
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      reconnectSubscription?.dispose();
    };
  }, [
    service,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    sessionId,
    workId,
    visible,
    revision,
    refresh,
  ]);

  return {
    latest,
    display: frozen ?? latest,
    error,
    refresh,
    following: frozen === null,
    pause: () => setFrozen((current) => current ?? latest),
    resume: () => {
      setFrozen(null);
      refresh();
    },
  };
}
