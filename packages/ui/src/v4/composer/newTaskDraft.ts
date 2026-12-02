import type { ComposerInitialConfig } from "@/store/zcodeSessionStoreTypes.js";
import type { ModelSelection } from "@zcode/shared/model-selection";
import type { SubmissionMode } from "@zcode/shared/zcode-protocol-v4";
import type { ModelSelectionView } from "@zcode/services";
import { readComposerRecent, resolveDraftInitialModelSelection } from "@/lib/composerRecent.js";
import {
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
  type V4ComposerDraft,
  type ComposerScope,
  resolveComposerScope,
  readComposerWorkspaceScope,
} from "@/v4/composer/composerDraftStore.js";

/**
 * 新草稿的初始权限模式。无项目草稿（scope.projectId === null）不继承 Recent 里的 "yolo"
 * （全自动/bypass）：回退为 "build"，用户仍可在当前会话手动切换，下次新开无项目草稿仍回 "build"。
 * 有归属项目的草稿保持原逻辑；Plan 始终初始化为 build，由 planEnabled 单独表达。
 */
export function resolveInitialDraftMode(
  recentMode: SubmissionMode | undefined,
  scope: ComposerScope | undefined,
): SubmissionMode {
  if (recentMode === undefined || recentMode === "plan") return "build";
  if (recentMode === "yolo" && scope?.projectId === null) return "build";
  return recentMode;
}

/**
 * 普通新任务与首次分享导入共用初始化；保留 Recent 原意图，由公共 View 解析有效选择。
 * recentModelSelection 只在模型取自 Recent 时返回，供草稿模型迁移识别来源。
 */
export function initializeNewTaskDraft(
  draft: V4ComposerDraft,
  workspacePath: string,
  workspaceIdentity: string | undefined,
  view: ModelSelectionView,
  scope?: ComposerScope,
): { draft: V4ComposerDraft; recentModelSelection?: ModelSelection } {
  const recent = readComposerRecent(workspacePath, workspaceIdentity, undefined, scope);
  return {
    draft: {
      ...draft,
      mode: resolveInitialDraftMode(recent?.mode, scope),
      planEnabled: false,
      modelSelection:
        recent?.modelSelection ??
        resolveDraftInitialModelSelection(view, null).selection ??
        undefined,
    },
    ...(recent?.modelSelection ? { recentModelSelection: recent.modelSelection } : {}),
  };
}

/** 首次导入由导航动作显式传参；复用历史或已有文字草稿不覆盖。 */
export function resolveImportedComposerConfig(
  result: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
    reused: boolean;
  },
  clientNamespace = "desktop",
): ComposerInitialConfig | undefined {
  const { workspacePath, workspaceIdentity, sessionId, reused } = result;
  if (reused || readV4ComposerDraft(workspacePath, workspaceIdentity, sessionId)) return undefined;
  const scope =
    readComposerWorkspaceScope(workspacePath, workspaceIdentity, clientNamespace) ??
    resolveComposerScope(null, workspaceIdentity, clientNamespace);
  const root = readV4ComposerDraft(workspacePath, workspaceIdentity, V4_DRAFT_SCOPE_ROOT, scope);
  return root?.mode
    ? {
        mode: root.mode,
        planEnabled: root.planEnabled ?? false,
        modelSelection: root.modelSelection,
      }
    : {};
}
