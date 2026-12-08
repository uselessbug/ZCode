import {
  rotateMissingPendingTaskDraft,
  type ComposerScope,
  type PendingTaskDraft,
} from "@/v4/composer/composerDraftStore.js";

const DRAFT_WORKSPACE_MISSING_CODE = "project.draft-workspace-missing";

/** 手机 bridge 返回的是普通错误对象，不能只认 instanceof Error。 */
function readErrorMessage(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String(error.message)
    : String(error);
}

/**
 * 以稳定 draftId 准备无项目草稿目录；已绑定目录被移走（project.draft-workspace-missing）时
 * 换绑新 draftId 重试一次。唯一的 rotate 入口，调用方不得各自复制这段逻辑。
 *
 * 约束：
 * - 正文草稿按 ComposerScope 存储，与 draftId 无关，换绑不会丢失已输入内容；
 * - 有在途首发 commandId 时 rotate 返回 null，原样抛出原错误，绝不覆盖在途命令；
 * - 已被其他入口换绑时沿用最新草稿的 workspacePath 做 reuseDraft 幂等校验，不强行重建；
 * - `isCurrent` 为 false（导航已过时）时不换绑，改抛 `onStale()` 的错误（缺省抛原错误），由调用方按取消处理。
 */
export async function prepareSessionWithDraftRotation<TTarget>(params: {
  scope: ComposerScope;
  draft: PendingTaskDraft;
  prepare: (draft: PendingTaskDraft, reuseDraft: boolean) => Promise<TTarget>;
  isCurrent?: () => boolean;
  onStale?: (error: unknown) => Error;
}): Promise<{ draft: PendingTaskDraft; target: TTarget }> {
  const { scope, prepare, isCurrent } = params;
  let draft = params.draft;
  try {
    return { draft, target: await prepare(draft, Boolean(draft.workspacePath)) };
  } catch (error) {
    if (isCurrent && !isCurrent()) throw params.onStale ? params.onStale(error) : error;
    if (!draft.workspacePath || !readErrorMessage(error).includes(DRAFT_WORKSPACE_MISSING_CODE)) {
      throw error;
    }
    const rotated = rotateMissingPendingTaskDraft(scope, draft.draftId);
    if (!rotated) throw error;
    draft = rotated;
    return { draft, target: await prepare(draft, Boolean(draft.workspacePath)) };
  }
}
