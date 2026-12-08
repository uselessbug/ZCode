import {
  type ZCodeAgentRuntimeExitedEvent,
  IZCodeAgentService,
  IZCodeTaskService,
  IWebPushService,
  IBotsService,
  IModelSelectionService,
  type ServiceCollection,
} from "@zcode/services";
import {
  createServiceLogger,
  type AutomationRepo as NodeAutomationRepo,
} from "@zcode/services/node";
import type { Event } from "@zcode/rpc";
import type {
  ModelSelection,
  TraceId,
  ZCodeAutomation,
  ZCodeAutomationBotDeliveryTarget,
  ZCodeAutomationRun,
  ZCodeAutomationRunOutcome,
  ZCodeAutomationTrigger,
  ZCodeTaskMode,
} from "@zcode/shared";

export class AutomationPermanentDispatchError extends Error {
  readonly failureKind = "permanent" as const;

  constructor(message: string) {
    super(message);
    this.name = "AutomationPermanentDispatchError";
  }
}

export type StandaloneAutomationRepoPort = Partial<
  Pick<NodeAutomationRepo, "ensureReady" | "close">
> &
  Pick<
    NodeAutomationRepo,
    | "get"
    | "getRun"
    | "getModelSelectionForDispatch"
    | "fixRunModelSelection"
    | "getBotDeliveryTarget"
    | "claimDue"
    | "claimManualRuns"
    | "upsertRunClaimed"
    | "ensureRunClaimed"
    | "markRunDispatch"
    | "markDispatched"
    | "markManualRunDispatched"
    | "markDispatchFailed"
    | "markRunOutcome"
    | "skipAndReschedule"
    | "releaseClaim"
    | "releaseManualClaim"
    | "touchManualClaim"
  >;

export type StandaloneAutomationTaskTerminalOutcome = {
  taskId: string;
  inputId?: string;
  outcome: "succeeded" | "failed" | "stopped";
  error?: string;
  interrupted?: boolean;
  terminalAt?: number;
};

export type StandaloneAutomationTaskServicePort = Pick<
  IZCodeTaskService,
  | "createTask"
  | "resumeTask"
  | "setAutomationSessionConfig"
  | "setConfigOption"
  | "sendPrompt"
  | "setTaskUnread"
> &
  Partial<Pick<IZCodeTaskService, "listActiveTaskIds" | "getTaskMeta">> & {
    onDynamicTaskTerminalOutcome(taskId: string): Event<StandaloneAutomationTaskTerminalOutcome>;
  };

export interface StandaloneAutomationAgentServicePort {
  onAgentRuntimeExited?(listener: (event: ZCodeAgentRuntimeExitedEvent) => void): {
    dispose(): void;
  };
}

export interface StandaloneAutomationModelSelectionPort {
  getView(input?: { selection: ModelSelection | null }): Promise<{
    selectionIssue?: unknown;
    effectiveSelection?: ModelSelection | null;
    preferredSelection?: ModelSelection | null;
  }>;
}

export interface StandaloneAutomationBotsPort {
  watchAutomationRun(params: {
    target: ZCodeAutomationBotDeliveryTarget;
    runId?: string;
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<void>;
}

export interface StandaloneAutomationTargetServices {
  taskService: StandaloneAutomationTaskServicePort;
  modelSelectionService: StandaloneAutomationModelSelectionPort;
  botsService?: StandaloneAutomationBotsPort;
  agentService?: StandaloneAutomationAgentServicePort;
}

export interface StandaloneAutomationLogger {
  info(message: string, details?: unknown): void;
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export interface StandaloneAutomationRunnerOptions {
  repo?: StandaloneAutomationRepoPort;
  cron?: {
    computeNextRunAt: (automation: ZCodeAutomation, now: number) => number | null;
    isOneShotAutomation: (automation: ZCodeAutomation) => boolean;
  };
  resolveTargetServices?: (automation: ZCodeAutomation) => StandaloneAutomationTargetServices;
  agentService?: StandaloneAutomationAgentServicePort;
  webPushService?: Pick<
    IWebPushService,
    "notifyAutomationEvent" | "markAutomationOwnedSessionTurn" | "clearAutomationOwnedSessionTurn"
  >;
  pollIntervalMs?: number;
  misfireGraceMs?: number;
  manualClaimHeartbeatMs?: number;
  runSettlementTimeoutMs?: number;
  reconcileGraceMs?: number;
  now?: () => number;
  logger?: StandaloneAutomationLogger;
}

export interface StandaloneAutomationRunner {
  start(services?: ServiceCollection): Promise<void>;
  wake(): void;
  canDispatchManualRun(): boolean;
  dispatchManualRun(params: {
    automation: ZCodeAutomation;
    run: ZCodeAutomationRun;
  }): Promise<void>;
  close(): Promise<void>;
}

export interface ClaimEntry {
  automationId: string;
  workspaceKey: string;
  trigger: ZCodeAutomationTrigger;
}

export function isPermanentDispatchError(error: unknown): boolean {
  return (
    error instanceof AutomationPermanentDispatchError ||
    (typeof error === "object" &&
      error !== null &&
      "failureKind" in error &&
      (error as { failureKind?: unknown }).failureKind === "permanent")
  );
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatRuntimeExitedDetail(event: ZCodeAgentRuntimeExitedEvent): string {
  if (event.cause === "native_out_of_memory") {
    return "Agent runtime exited unexpectedly (out of memory)";
  }
  if (event.signal) {
    return `Agent runtime exited unexpectedly (signal=${event.signal})`;
  }
  return `Agent runtime exited unexpectedly (code=${event.exitCode ?? "unknown"})`;
}

export function resolveServicesFromCollection(
  attachedServices: ServiceCollection | undefined,
): StandaloneAutomationTargetServices {
  if (!attachedServices) {
    throw new AutomationPermanentDispatchError("Standalone automation services are not ready.");
  }
  const taskService = attachedServices.getOptional(IZCodeTaskService);
  const modelSelectionService = attachedServices.getOptional(IModelSelectionService);
  if (!taskService || !modelSelectionService) {
    throw new AutomationPermanentDispatchError(
      "Standalone automation task or model selection service is unavailable.",
    );
  }
  const botsService = attachedServices.getOptional(IBotsService);
  const agentService = attachedServices.getOptional(IZCodeAgentService);
  return {
    taskService,
    modelSelectionService,
    ...(botsService ? { botsService } : {}),
    ...(agentService ? { agentService } : {}),
  };
}

export async function resolveSubmissionModelSelection(params: {
  selection?: ModelSelection;
  fixedSelection?: ModelSelection;
  readSelection: () => Promise<ModelSelection | undefined>;
  modelSelectionService: StandaloneAutomationModelSelectionPort;
}): Promise<ModelSelection> {
  if (params.fixedSelection) {
    return params.fixedSelection;
  }
  const selection = (await params.readSelection()) ?? params.selection;
  if (selection) {
    const view = await params.modelSelectionService.getView({ selection });
    if (view.selectionIssue || !view.effectiveSelection?.options?.reasoningLevel) {
      throw new Error("Automation 模型选择不可用，请重新选择模型与思考档位");
    }
    return view.effectiveSelection;
  }
  const preferredSelection = (await params.modelSelectionService.getView()).preferredSelection;
  if (!preferredSelection?.options?.reasoningLevel) {
    throw new Error("Automation 无法从目标 Host 解析首选模型");
  }
  return preferredSelection;
}

export async function applyConfigToExistingTask(params: {
  taskService: StandaloneAutomationTaskServicePort;
  taskId: string;
  traceId: TraceId;
  modelSelection?: ModelSelection;
  mode?: string;
}): Promise<void> {
  if (params.modelSelection) {
    await params.taskService.setAutomationSessionConfig({
      taskId: params.taskId,
      traceId: params.traceId,
      modelSelection: params.modelSelection,
      thoughtLevel: params.modelSelection.options?.reasoningLevel,
      mode: params.mode?.trim() as ZCodeTaskMode | undefined,
    });
    return;
  }
  if (params.mode?.trim()) {
    await params.taskService.setConfigOption({
      taskId: params.taskId,
      traceId: params.traceId,
      configId: "mode",
      value: params.mode.trim(),
    });
  }
}

export async function releaseAutomationClaimBestEffort(params: {
  repo: StandaloneAutomationRepoPort;
  log: StandaloneAutomationLogger;
  runId: string;
  claim: ClaimEntry;
}): Promise<void> {
  try {
    if (params.claim.trigger === "manual") {
      await params.repo.releaseManualClaim(params.claim.automationId, params.claim.workspaceKey);
    } else {
      await params.repo.releaseClaim(params.claim.automationId);
    }
  } catch (error) {
    params.log.warn(
      `释放 standalone automation claim 失败 automation=${params.claim.automationId} runId=${params.runId}`,
      error,
    );
  }
}

export async function recordAutomationRunOutcomeBestEffort(params: {
  repo: StandaloneAutomationRepoPort;
  log: StandaloneAutomationLogger;
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: ZCodeAutomationTrigger;
  outcome: ZCodeAutomationRunOutcome;
  error?: string;
}): Promise<void> {
  try {
    await params.repo.ensureRunClaimed({
      runId: params.runId,
      automationId: params.automationId,
      workspaceKey: params.workspaceKey,
      scheduledAt: params.scheduledAt,
      trigger: params.trigger,
    });
    await params.repo.markRunOutcome(params.runId, params.outcome, params.error);
  } catch (error) {
    params.log.warn(
      `回写 standalone automation run 结果失败 automation=${params.automationId} runId=${params.runId}`,
      error,
    );
  }
}

export function createDefaultAutomationLogger(): StandaloneAutomationLogger {
  const serviceLogger = createServiceLogger("standalone-automation-runner");
  return {
    info: (message: string, details?: unknown) => serviceLogger.info(undefined, message, details),
    warn: (message: string, error?: unknown) => serviceLogger.warn(undefined, message, error),
    error: (message: string, error?: unknown) => serviceLogger.error(undefined, message, error),
  };
}

export function notifyStandaloneAutomationFailed(params: {
  webPush: StandaloneAutomationRunnerOptions["webPushService"] | undefined;
  automation: ZCodeAutomation;
  runId: string;
  occurredAt: number;
  detail?: string;
  sessionId?: string;
  sessionTerminalAt?: number;
}): void {
  params.webPush?.notifyAutomationEvent({
    kind: "automation_failed",
    runId: params.runId,
    automationTitle: params.automation.title,
    ...(params.detail ? { detail: params.detail } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    workspacePath: params.automation.workspacePath,
    ...(params.automation.workspaceIdentity
      ? { workspaceIdentity: params.automation.workspaceIdentity }
      : {}),
    occurredAt: params.occurredAt,
    ...(params.sessionTerminalAt !== undefined
      ? { sessionTerminalAt: params.sessionTerminalAt }
      : {}),
  });
}

export async function watchBotDeliveryBestEffort(params: {
  botsService?: StandaloneAutomationBotsPort;
  repo: StandaloneAutomationRepoPort;
  log: StandaloneAutomationLogger;
  automation: ZCodeAutomation;
  workspaceKey: string;
  runId: TraceId;
  taskId: string;
}): Promise<void> {
  if (!params.botsService) return;
  try {
    const botTarget = await params.repo.getBotDeliveryTarget(
      params.automation.automationId,
      params.workspaceKey,
    );
    if (!botTarget) return;
    await params.botsService.watchAutomationRun({
      target: botTarget,
      runId: params.runId,
      taskId: params.taskId,
      workspacePath: params.automation.workspacePath,
      ...(params.automation.workspaceIdentity
        ? { workspaceIdentity: params.automation.workspaceIdentity }
        : {}),
    });
  } catch (error) {
    params.log.warn(
      `standalone automation Bot delivery subscription failed automation=${params.automation.automationId}`,
      error,
    );
  }
}

export async function recordDispatchFailureBestEffort(params: {
  repo: StandaloneAutomationRepoPort;
  log: StandaloneAutomationLogger;
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: ZCodeAutomationTrigger;
  resolvedTaskId?: string;
  errorMessage: string;
}): Promise<void> {
  await recordAutomationRunOutcomeBestEffort({
    repo: params.repo,
    log: params.log,
    runId: params.runId,
    automationId: params.automationId,
    workspaceKey: params.workspaceKey,
    scheduledAt: params.scheduledAt,
    trigger: params.trigger,
    outcome: "failed",
    error: params.errorMessage,
  });

  await params.repo
    .markRunDispatch({
      runId: params.runId,
      dispatchStatus: "failed_to_dispatch",
      ...(params.resolvedTaskId ? { sessionId: params.resolvedTaskId } : {}),
      error: params.errorMessage,
    })
    .catch((markError) => {
      params.log.warn(
        `回写 standalone automation 派发失败状态失败 automation=${params.automationId} runId=${params.runId}`,
        markError,
      );
    });
}
