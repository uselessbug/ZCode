import type { ComposerInitialConfig } from "@/store/zcodeSessionStoreTypes.js";
import type { ModelSelection } from "@zcode/shared/model-selection";
import type { SubmissionMode } from "@zcode/shared/zcode-protocol-v4";
import type { ModelSelectionView } from "@zcode/services";
import { completeNewModelSelection } from "@zcode/provider";
import {
  isSelectionInView,
  readComposerRecent,
  resolveDraftInitialModelSelection,
} from "@/lib/composerRecent.js";
import { logger } from "@/logger.js";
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
 * recentModelSelection 只在模型取自 Recent 时返回，供草稿模型迁移识别来源；它始终是存储的
 * 原 Recent（补档前的值），迁移按存储值比对改写 Recent。
 */
export function initializeNewTaskDraft(
  draft: V4ComposerDraft,
  workspacePath: string,
  workspaceIdentity: string | undefined,
  view: ModelSelectionView,
  scope?: ComposerScope,
): { draft: V4ComposerDraft; recentModelSelection?: ModelSelection } {
  const recent = readComposerRecent(workspacePath, workspaceIdentity, undefined, scope);
  const recentSelection = recent?.modelSelection;
  return {
    draft: {
      ...draft,
      mode: resolveInitialDraftMode(recent?.mode, scope),
      planEnabled: false,
      modelSelection: recentSelection
        ? completeRecentReasoningLevel(view, recentSelection)
        : (resolveDraftInitialModelSelection(view, null).selection ?? undefined),
    },
    ...(recentSelection ? { recentModelSelection: recentSelection } : {}),
  };
}

/**
 * Bug 根因：用户在设置里自定义模型的 reasoningLevel.values 后，Recent 的档位可能已不在列表里。
 * 新建任务原样沿用它，入口档位为空（旧界面显示「—」、滑块停在首格），发送被静默禁用。
 * 产品规则（docs/composer-model-thinking.md「新建任务补档」）：只在新建任务且没有文字草稿时，
 * 模型仍在就补同模型最高档，与主动选模同一规则；模型或 Provider 已不在 View 时原样保留，
 * 由界面留空，不换成其他模型。已有任务、已有草稿等其他场景不经过这里，失效档位仍留空。
 * 只改本次草稿，不改写 Recent；Recent 仍只在真实发送被接纳时写入。
 */
function completeRecentReasoningLevel(
  view: ModelSelectionView,
  recent: ModelSelection,
): ModelSelection {
  if (isSelectionInView(view, recent)) return recent;
  const completed = completeNewModelSelection(view, {
    providerId: recent.providerId,
    modelId: recent.modelId,
  });
  if (!completed) return recent;
  logger.debug("[new-task-draft] Recent 档位失效，补同模型最高档", {
    providerId: recent.providerId,
    modelId: recent.modelId,
    from: recent.options?.reasoningLevel ?? null,
    to: completed.options?.reasoningLevel ?? null,
  });
  return completed;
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
