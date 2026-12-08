import { useCallback, useEffect, useRef } from "react";
import type { IServiceAccessor } from "@zcode/services";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { logger } from "@/logger.js";
import type { TabStore, TabStoreState } from "@/store/tabStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import {
  bindPendingTaskDraft,
  ensurePendingTaskDraft,
  readPendingTaskDraft,
  rememberComposerWorkspaceScope,
  resolveComposerScope,
} from "@/v4/composer/composerDraftStore.js";
import { prepareSessionWithDraftRotation } from "@/v4/composer/prepareSessionWithDraftRotation.js";

const NAVIGATION_CANCELLED_ERROR_CODE = "project.navigation-cancelled";

function createNavigationCancelledError(): Error {
  return new Error(NAVIGATION_CANCELLED_ERROR_CODE);
}

function getErrorMessage(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String(error.message)
    : String(error);
}

export function useConversationWorkspaceActions({
  services,
  addTab,
  createTask,
  setWorkspaceActionError,
  composerClientNamespace,
  navigationSequenceRef,
  tabStoreApi,
  activeWorkspacePath,
  activeWorkspaceIdentity,
}: {
  services: IServiceAccessor;
  addTab: TabStoreState["addTab"];
  createTask: (source: string, request?: CreateTaskRequest) => Promise<void>;
  setWorkspaceActionError: (error: string | null) => void;
  composerClientNamespace?: string;
  navigationSequenceRef?: { current: number };
  tabStoreApi?: TabStore;
  activeWorkspacePath?: string | null;
  activeWorkspaceIdentity?: string | null;
}) {
  const localNavigationSequence = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      localNavigationSequence.current += 1;
    };
  }, []);

  const handleSelectConversationWorkspace = useCallback(
    (path: string) => {
      // 对话工作区是 app 管理的独立 cwd，不属于用户项目：不走跨窗口项目激活，
      // 也不写 recentProjects，只用 purpose 让展示层把它归到“对话”。
      logger.info("[Root] select conversation workspace", { path });
      addTab(path, { workspacePurpose: "conversation" });
      setWorkspaceActionError(null);
    },
    [addTab, setWorkspaceActionError],
  );

  const handleResolveConversationWorkspace = useCallback(async () => {
    const sequenceRef = navigationSequenceRef ?? localNavigationSequence;
    const sequence = ++sequenceRef.current;
    const originTab = tabStoreApi ? tabStoreApi.getState().activeTabId : undefined;
    const originWorkspace = activeWorkspacePath
      ? useZCodeSessionStore
          .getState()
          .getWorkspaceState(activeWorkspacePath, activeWorkspaceIdentity ?? undefined)
      : null;
    const isCurrent = () =>
      mountedRef.current &&
      sequence === sequenceRef.current &&
      (!tabStoreApi || tabStoreApi.getState().activeTabId === originTab) &&
      (!activeWorkspacePath ||
        (() => {
          const state = useZCodeSessionStore
            .getState()
            .getWorkspaceState(activeWorkspacePath, activeWorkspaceIdentity ?? undefined);
          return (
            state.activeTaskId === originWorkspace?.activeTaskId &&
            state.draftFocusVersion === originWorkspace?.draftFocusVersion
          );
        })());
    try {
      const projectService = services.projectService;
      if (!projectService) throw new Error("project.service-unavailable");
      // 非项目工作区必须绑定稳定 draftId：prepareSession 按 draftId 分配目录，
      // 重复点击、回包丢失与刷新重连都命中同一目录，不会另建空目录。
      const scope = resolveComposerScope(null, undefined, composerClientNamespace);
      const { draft: pendingDraft, target: result } = await prepareSessionWithDraftRotation({
        scope,
        draft: ensurePendingTaskDraft(scope),
        isCurrent,
        onStale: createNavigationCancelledError,
        prepare: (draft, reuseDraft) =>
          projectService.prepareSession({ draftId: draft.draftId, reuseDraft }),
      });
      if (!isCurrent()) throw createNavigationCancelledError();
      const currentDraft = readPendingTaskDraft(scope);
      if (!currentDraft || currentDraft.draftId !== pendingDraft.draftId) {
        throw createNavigationCancelledError();
      }
      // 目录就绪后写回草稿绑定与 workspace scope，供编辑器按同一归属读取草稿。
      bindPendingTaskDraft(scope, pendingDraft.draftId, result.workspacePath);
      rememberComposerWorkspaceScope(result.workspacePath, result.workspaceIdentity, scope);
      setWorkspaceActionError(null);
      return result.workspacePath;
    } catch (error) {
      const message = getErrorMessage(error);
      if (message === NAVIGATION_CANCELLED_ERROR_CODE || !isCurrent()) {
        logger.debug("[Root] conversation workspace resolution cancelled", { error });
        throw error;
      }
      logger.error("[Root] ensure conversation workspace failed", { error });
      setWorkspaceActionError(message);
      throw error;
    }
  }, [
    activeWorkspaceIdentity,
    activeWorkspacePath,
    composerClientNamespace,
    navigationSequenceRef,
    services.projectService,
    setWorkspaceActionError,
    tabStoreApi,
  ]);

  const handleEnsureConversationWorkspace = useCallback(async () => {
    const path = await handleResolveConversationWorkspace();
    handleSelectConversationWorkspace(path);
    return path;
  }, [handleResolveConversationWorkspace, handleSelectConversationWorkspace]);

  const handleCreateConversationTask = useCallback(
    (request?: CreateTaskRequest) => createTask("task section new task", request),
    [createTask],
  );

  return {
    handleSelectConversationWorkspace,
    handleResolveConversationWorkspace,
    handleEnsureConversationWorkspace,
    handleCreateConversationTask,
  };
}
