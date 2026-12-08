import { useEffect, useRef } from "react";
import type { IServiceAccessor } from "@zcode/services";
import type { IPlatformService } from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { ensureTaskNavigationWorkspace } from "@/app-shell/taskNavigationWorkspace.js";
import { requestNotificationTaskNavigation } from "@/app-shell/useWorkspaceTaskNavigation.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getRemoteWorkspaceSession } from "@/store/remoteWorkspaceSessionStore.js";
import { isWorkspaceTab, type TabStoreState, type WorkspaceTabState } from "@/store/tabStore.js";
import { useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import {
  isWebRemoteControlMobileHomeListVisible,
  subscribeWebRemoteControlMobileHomeListVisibility,
} from "@/WebRemoteControlMobileShell.js";

type NotificationTaskContext = { workspacePath?: string; workspaceIdentity?: string };
type NotificationTaskTarget = { workspacePath: string; workspaceIdentity?: string };
type NotificationTaskLookup = NotificationTaskTarget | "retry" | null;

/** 冷启动时 workspace 列表可能还在加载，通知点击最多等待这么久再放弃。 */
const NOTIFICATION_TASK_WAIT_MS = 12_000;
/** 连接断线或目标服务暂不可用时的重试间隔；总时长仍受 NOTIFICATION_TASK_WAIT_MS 约束。 */
const NOTIFICATION_TASK_RETRY_MS = 400;

/** 为 workspace tab 选择任务查询服务；远程 tab 未连接时返回 null，由调用方等待重连。 */
function resolveLookupServices(
  tab: Pick<WorkspaceTabState, "remoteSessionId" | "remoteTarget"> | undefined,
  baseServices: IServiceAccessor | null,
): IServiceAccessor | null {
  if (tab?.remoteSessionId) return getRemoteWorkspaceSession(tab.remoteSessionId)?.services ?? null;
  if (tab?.remoteTarget) return null;
  return baseServices;
}

/**
 * 向 Host 索引确认任务存在并取得真实归属：明确返回 null 才表示不存在，RPC 抛错交给调用方重试。
 * 独立 Web 的浏览器本地 tab 没有 canonical identity，带 identity 查不到时再按纯 path 查一次。
 */
async function lookupTask(
  services: IServiceAccessor,
  taskId: string,
  workspacePath: string,
  workspaceIdentity: string | undefined,
  allowIdentityFallback: boolean,
): Promise<NotificationTaskTarget | null> {
  const query = (identity: string | undefined) =>
    services.zcodeTaskService.getTaskMeta({
      workspacePath,
      ...(identity ? { workspaceIdentity: identity } : {}),
      taskId,
    });
  let meta = await query(workspaceIdentity);
  let usedIdentity = workspaceIdentity;
  if (!meta && workspaceIdentity && allowIdentityFallback) {
    meta = await query(undefined);
    usedIdentity = undefined;
  }
  if (!meta) return null;
  const resolvedIdentity = meta.workspaceIdentity ?? usedIdentity;
  return {
    workspacePath: meta.workspacePath || workspacePath,
    ...(resolvedIdentity ? { workspaceIdentity: resolvedIdentity } : {}),
  };
}

/** 带 workspacePath 时直接验证该 workspace；只有 taskId 时遍历已打开的 workspace tab 逐个查询。 */
async function locateTask(params: {
  taskId: string;
  context: NotificationTaskContext | undefined;
  tabs: TabStoreState["tabs"];
  baseServices: IServiceAccessor | null;
}): Promise<NotificationTaskLookup> {
  const { taskId, context, baseServices } = params;
  const workspaceTabs = params.tabs.filter(isWorkspaceTab);
  if (context?.workspacePath) {
    const targetPath = context.workspacePath;
    const targetIdentity = context.workspaceIdentity;
    // 浏览器本地 tab 没有 identity，允许忽略 identity 回退到同路径的本地 tab。
    const tab =
      workspaceTabs.find(
        (candidate) =>
          candidate.workspacePath === targetPath &&
          (targetIdentity
            ? candidate.workspaceIdentity === targetIdentity
            : !candidate.workspaceIdentity),
      ) ??
      workspaceTabs.find(
        (candidate) =>
          candidate.workspacePath === targetPath &&
          !candidate.remoteSessionId &&
          !candidate.remoteTarget,
      );
    const services = resolveLookupServices(tab, baseServices);
    if (!services) return "retry";
    try {
      return await lookupTask(services, taskId, targetPath, targetIdentity, true);
    } catch (error) {
      logger.warn("[Root] 通知任务查询失败，等待连接恢复后重试", { taskId, error });
      return "retry";
    }
  }
  let needsRetry = false;
  for (const tab of workspaceTabs) {
    const services = resolveLookupServices(tab, baseServices);
    if (!services) {
      needsRetry = true;
      continue;
    }
    try {
      const found = await lookupTask(
        services,
        taskId,
        tab.workspacePath,
        tab.workspaceIdentity,
        false,
      );
      if (found) return found;
    } catch (error) {
      logger.warn("[Root] 遍历 workspace 查询通知任务失败", {
        taskId,
        workspacePath: tab.workspacePath,
        error,
      });
      needsRetry = true;
    }
  }
  return needsRetry ? "retry" : null;
}

/**
 * 激活通知目标 workspace，返回 tab 实际使用的 identity；目标暂不可用时返回 null。
 * 服务端通知带 canonical identity，而浏览器本地 tab 没有，所以 identity 未命中时先退回纯 path 激活，
 * 仍未打开则新建本地 tab（历史 tab 未恢复完成时不能新建，否则会被随后的 restoreTabs 覆盖）。
 */
function activateWorkspace(
  target: NotificationTaskTarget,
  deps: {
    activateTabByPath: (path: string, options?: { workspaceIdentity?: string }) => boolean;
    addTab: (path: string) => void;
    getActiveWorkspaceTab: () => { workspacePath: string; workspaceIdentity?: string } | undefined;
    canOpenTab: boolean;
  },
): { workspaceIdentity: string | undefined } | null {
  const resolveIdentity = (fallback: string | undefined) => {
    const active = deps.getActiveWorkspaceTab();
    return active?.workspacePath === target.workspacePath ? active.workspaceIdentity : fallback;
  };
  const strict = ensureTaskNavigationWorkspace({
    workspacePath: target.workspacePath,
    workspaceIdentity: target.workspaceIdentity,
    activateTabByPath: deps.activateTabByPath,
    addLocalWorkspaceTab: (path) => {
      if (deps.canOpenTab) deps.addTab(path);
    },
  });
  if (strict.accepted) {
    return deps.canOpenTab || !strict.openedLocalTab
      ? { workspaceIdentity: resolveIdentity(target.workspaceIdentity) }
      : null;
  }
  if (deps.activateTabByPath(target.workspacePath)) {
    return { workspaceIdentity: resolveIdentity(undefined) };
  }
  if (!deps.canOpenTab) return null;
  deps.addTab(target.workspacePath);
  return { workspaceIdentity: resolveIdentity(undefined) };
}

export interface StandaloneWebNotificationEffectsParams {
  /** 显式的独立 Web 身份；绝不通过平台能力嗅探。 */
  standaloneWeb: boolean;
  platform: IPlatformService;
  addTab: (workspacePath: string) => void;
  activateTabByPath: (workspacePath: string, options?: { workspaceIdentity?: string }) => boolean;
  /** 历史 tab 与初始 workspace 注入均已完成；之前不能解析通知目标，否则 addTab 会被 restoreTabs 覆盖。 */
  isReady: boolean;
  failureMessage: string;
}

/**
 * 独立 Web 的通知点击与活跃会话同步（桌面端由 Main 处理，不挂载）。
 * - 点击：等待就绪后用 getTaskMeta 定位任务（连接断线按 400ms 重试，总计 12s），再切换工作区跳回任务；
 * - 活跃会话：向通知控制器上报"正在被查看"的任务，手机停在 Home 列表时上报 null。
 */
export function useStandaloneWebNotificationEffects({
  standaloneWeb,
  platform,
  addTab,
  activateTabByPath,
  isReady,
  failureMessage,
}: StandaloneWebNotificationEffectsParams): void {
  const tabStoreApi = useTabStoreApi();
  const baseServices = useOptionalBaseWorkspaceServices();
  const envRef = useRef({ addTab, activateTabByPath, isReady, baseServices, failureMessage });
  envRef.current = { addTab, activateTabByPath, isReady, baseServices, failureMessage };
  const wakeRef = useRef<(() => void) | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (isReady) wakeRef.current?.();
  }, [isReady]);

  useEffect(() => {
    if (!standaloneWeb) return;
    const disposeClick = platform.onTaskNotificationClick(
      (taskId: string, context?: NotificationTaskContext) => {
        logger.info("[Root] standalone onTaskNotificationClick:", taskId);
        cancelRef.current?.();
        const run = { cancelled: false };
        const cancel = () => {
          run.cancelled = true;
          wakeRef.current?.();
        };
        cancelRef.current = cancel;
        const deadline = Date.now() + NOTIFICATION_TASK_WAIT_MS;
        // 可被就绪/重连事件提前唤醒的等待，且不会越过总超时。
        const wait = (ms: number) =>
          new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              if (wakeRef.current === finish) wakeRef.current = null;
              resolve();
            };
            const timer = setTimeout(finish, Math.max(0, Math.min(ms, deadline - Date.now())));
            wakeRef.current = finish;
          });
        const fail = (reason: string) => {
          logger.warn(`[Root] standalone onTaskNotificationClick: ${reason}:`, taskId);
          toast(envRef.current.failureMessage);
        };

        void (async () => {
          try {
            while (!envRef.current.isReady) {
              if (run.cancelled) return;
              if (Date.now() >= deadline) return fail("workspace not ready");
              await wait(deadline - Date.now());
            }
            let located: NotificationTaskLookup = "retry";
            while (!run.cancelled) {
              located = await locateTask({
                taskId,
                context,
                tabs: tabStoreApi.getState().tabs,
                baseServices: envRef.current.baseServices,
              });
              if (located !== "retry" || Date.now() >= deadline) break;
              // 连接断线重连时 RPC 会暂时失败，等待恢复而不是判定任务不存在。
              await wait(NOTIFICATION_TASK_RETRY_MS);
            }
            if (run.cancelled) return;
            if (!located || located === "retry") {
              return fail(located === "retry" ? "task lookup timed out" : "task not found");
            }
            const env = envRef.current;
            const activated = activateWorkspace(located, {
              activateTabByPath: env.activateTabByPath,
              addTab: env.addTab,
              getActiveWorkspaceTab: () => {
                const { tabs, activeTabId } = tabStoreApi.getState();
                const active = tabs.find((tab) => tab.id === activeTabId);
                return active && isWorkspaceTab(active) ? active : undefined;
              },
              canOpenTab: env.isReady,
            });
            if (!activated) return fail("workspace unavailable");
            // 与侧栏点击任务同一条路径：分屏同步、选中并清未读，窄屏切入 Chat。
            requestNotificationTaskNavigation({
              workspacePath: located.workspacePath,
              ...(activated.workspaceIdentity
                ? { workspaceIdentity: activated.workspaceIdentity }
                : {}),
              taskId,
              revealChat: true,
            });
          } catch (error) {
            logger.warn("[Root] standalone onTaskNotificationClick failed", { taskId, error });
            if (!run.cancelled) toast(envRef.current.failureMessage);
          } finally {
            if (cancelRef.current === cancel) cancelRef.current = null;
          }
        })();
      },
    );
    return () => {
      disposeClick();
      cancelRef.current?.();
      cancelRef.current = null;
    };
  }, [standaloneWeb, platform, tabStoreApi]);

  const activeTab = useTabStore((state: TabStoreState) => {
    const tab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
    return tab && isWorkspaceTab(tab) ? tab : undefined;
  });
  const viewingWorkspacePath = activeTab?.workspacePath;
  const viewingWorkspaceIdentity = activeTab?.workspaceIdentity;
  const lastSyncedSessionIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (!standaloneWeb) return;
    const sync = (): void => {
      // 设置页等非 workspace tab、或手机停在 Home 列表时聊天区未显示，上报 null 让通知照常展示。
      const nextSessionId =
        viewingWorkspacePath && !isWebRemoteControlMobileHomeListVisible()
          ? (useZCodeSessionStore
              .getState()
              .getWorkspaceState(viewingWorkspacePath, viewingWorkspaceIdentity).activeTaskId ??
            null)
          : null;
      if (nextSessionId === lastSyncedSessionIdRef.current) return;
      lastSyncedSessionIdRef.current = nextSessionId;
      platform.syncActiveTaskSession(nextSessionId);
    };
    sync();
    const unsubscribeSession = useZCodeSessionStore.subscribe(sync);
    const unsubscribeHome = subscribeWebRemoteControlMobileHomeListVisibility(sync);
    return () => {
      unsubscribeSession();
      unsubscribeHome();
    };
  }, [standaloneWeb, viewingWorkspacePath, viewingWorkspaceIdentity, platform]);
}
