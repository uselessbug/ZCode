import {
  AutomationRepo,
  DISPATCH_MAX_ATTEMPTS,
  computeAutomationNextRunAt,
  isOneShotAutomation,
} from "@zcode/services/node";
import { IZCodeAgentService, IWebPushService, type ServiceCollection } from "@zcode/services";
import {
  formatModelPickerValue,
  resolveWorkspaceKey,
  type ModelSelection,
  type TraceId,
  type ZCodeAutomation,
  type ZCodeAutomationRun,
  type ZCodeAutomationRunOutcome,
  type ZCodeAutomationTrigger,
} from "@zcode/shared";
import {
  AutomationPermanentDispatchError,
  applyConfigToExistingTask,
  createDefaultAutomationLogger,
  formatErrorMessage,
  formatRuntimeExitedDetail,
  isPermanentDispatchError,
  notifyStandaloneAutomationFailed,
  recordAutomationRunOutcomeBestEffort,
  recordDispatchFailureBestEffort,
  releaseAutomationClaimBestEffort,
  resolveServicesFromCollection,
  resolveSubmissionModelSelection,
  watchBotDeliveryBestEffort,
  type ClaimEntry,
  type StandaloneAutomationAgentServicePort,
  type StandaloneAutomationRepoPort,
  type StandaloneAutomationRunner,
  type StandaloneAutomationRunnerOptions,
  type StandaloneAutomationTargetServices,
  type StandaloneAutomationTaskServicePort,
} from "./standaloneAutomationHelpers.js";

export {
  AutomationPermanentDispatchError,
  type StandaloneAutomationAgentServicePort,
  type StandaloneAutomationBotsPort,
  type StandaloneAutomationLogger,
  type StandaloneAutomationModelSelectionPort,
  type StandaloneAutomationRepoPort,
  type StandaloneAutomationRunner,
  type StandaloneAutomationRunnerOptions,
  type StandaloneAutomationTargetServices,
  type StandaloneAutomationTaskServicePort,
  type StandaloneAutomationTaskTerminalOutcome,
} from "./standaloneAutomationHelpers.js";

const POLL_INTERVAL_MS = 20_000;
const MISFIRE_GRACE_MS = 5 * 60_000;
const MANUAL_CLAIM_HEARTBEAT_MS = 60_000;
const DEFAULT_RUN_SETTLEMENT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_RECONCILE_GRACE_MS = 60_000;

/**
 * 独立 HTTP Server 内的轻量定时任务调度与派发器。
 * 直接复用 AutomationRepo + IZCodeTaskService + IWebPushService，不依赖 Electron 或 Desktop 进程模型。
 */
export function createStandaloneAutomationRunner(
  options: StandaloneAutomationRunnerOptions = {},
): StandaloneAutomationRunner {
  const ownsRepo = !options.repo;
  const repo: StandaloneAutomationRepoPort = options.repo ?? new AutomationRepo();
  const cron = options.cron ?? {
    computeNextRunAt: computeAutomationNextRunAt,
    isOneShotAutomation,
  };
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const misfireGraceMs = options.misfireGraceMs ?? MISFIRE_GRACE_MS;
  const manualClaimHeartbeatMs = options.manualClaimHeartbeatMs ?? MANUAL_CLAIM_HEARTBEAT_MS;
  const runSettlementTimeoutMs =
    options.runSettlementTimeoutMs ?? DEFAULT_RUN_SETTLEMENT_TIMEOUT_MS;
  const reconcileGraceMs = options.reconcileGraceMs ?? DEFAULT_RECONCILE_GRACE_MS;
  const currentNow = options.now ?? Date.now;
  const log = options.logger ?? createDefaultAutomationLogger();

  let attachedServices: ServiceCollection | undefined;
  let ready = false;
  let disposed = false;
  let ticking = false;
  let tickRequested = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let closePromise: Promise<void> | null = null;

  interface ActiveRunRecord {
    runId: string;
    automation: ZCodeAutomation;
    taskService: StandaloneAutomationTaskServicePort;
    workspaceKey: string;
    taskId: string;
    trigger: ZCodeAutomationTrigger;
    scheduledAt: number | null;
    startedAt: number;
    settled: boolean;
    disposeSubscription: () => void;
  }

  const pendingClaimedItems = new Map<string, ClaimEntry>();
  const inFlightClaims = new Map<string, ClaimEntry>();
  const activeRuns = new Map<string, ActiveRunRecord>();
  const runSubscriptions = new Map<string, { dispose(): void }>();
  const activeDispatches = new Set<Promise<void>>();
  const subscribedAgentServices = new Set<StandaloneAutomationAgentServicePort>();
  const runtimeExitedDisposables: Array<{ dispose(): void }> = [];

  const getWebPush = () => options.webPushService ?? attachedServices?.getOptional(IWebPushService);

  const attachAgentServiceListener = (
    agentService: StandaloneAutomationAgentServicePort | undefined,
  ): void => {
    if (
      disposed ||
      !agentService?.onAgentRuntimeExited ||
      subscribedAgentServices.has(agentService)
    ) {
      return;
    }
    subscribedAgentServices.add(agentService);
    const disposable = agentService.onAgentRuntimeExited((event) => {
      if (disposed) return;
      const matchingRuns = Array.from(activeRuns.values()).filter(
        (record) => !record.settled && record.workspaceKey === event.workspaceKey,
      );
      if (matchingRuns.length === 0) return;
      const detail = formatRuntimeExitedDetail(event);
      queueMicrotask(() => {
        if (disposed) return;
        for (const record of matchingRuns) {
          if (record.settled || !activeRuns.has(record.runId)) continue;
          settleActiveRun(record.runId, {
            outcome: "failed",
            error: detail,
          });
        }
      });
    });
    runtimeExitedDisposables.push(disposable);
  };

  const resolveServices = (automation: ZCodeAutomation): StandaloneAutomationTargetServices => {
    const resolved = options.resolveTargetServices
      ? options.resolveTargetServices(automation)
      : resolveServicesFromCollection(attachedServices);
    attachAgentServiceListener(resolved.agentService);
    return resolved;
  };

  const hasActiveRunForAutomation = (automationId: string, workspaceKey: string): boolean => {
    for (const record of activeRuns.values()) {
      if (
        !record.settled &&
        record.automation.automationId === automationId &&
        record.workspaceKey === workspaceKey
      ) {
        return true;
      }
    }
    return false;
  };

  const hasActiveRunForTask = (workspaceKey: string, taskId: string): boolean => {
    for (const record of activeRuns.values()) {
      if (!record.settled && record.workspaceKey === workspaceKey && record.taskId === taskId) {
        return true;
      }
    }
    return false;
  };

  const disposeRunSubscription = (key: string): void => {
    const sub = runSubscriptions.get(key);
    if (!sub) return;
    runSubscriptions.delete(key);
    sub.dispose();
  };

  const releaseClaimBestEffort = async (runId: string, claim: ClaimEntry): Promise<void> => {
    inFlightClaims.delete(runId);
    await releaseAutomationClaimBestEffort({ repo, log, runId, claim });
  };

  const recordRunOutcomeBestEffort = (params: {
    runId: string;
    automationId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: ZCodeAutomationTrigger;
    outcome: ZCodeAutomationRunOutcome;
    error?: string;
  }): Promise<void> => recordAutomationRunOutcomeBestEffort({ ...params, repo, log });

  const notifyAutomationFailed = (params: {
    automation: ZCodeAutomation;
    runId: string;
    detail?: string;
    sessionId?: string;
    sessionTerminalAt?: number;
  }): void =>
    notifyStandaloneAutomationFailed({
      ...params,
      webPush: getWebPush(),
      occurredAt: currentNow(),
    });

  const settleActiveRun = (
    runId: string,
    settlement: {
      outcome: "succeeded" | "failed" | "stopped";
      error?: string;
      interrupted?: boolean;
      terminalAt?: number;
    },
  ): void => {
    const record = activeRuns.get(runId);
    if (!record || record.settled) return;
    record.settled = true;
    activeRuns.delete(runId);
    record.disposeSubscription();
    inFlightClaims.delete(runId);

    const interrupted = settlement.interrupted === true || settlement.outcome === "stopped";
    const recordedOutcome: ZCodeAutomationRunOutcome = interrupted
      ? "failed"
      : settlement.outcome === "failed"
        ? "failed"
        : "succeeded";
    const recordedError = interrupted
      ? settlement.error?.trim() || "Interrupted"
      : recordedOutcome === "failed"
        ? settlement.error?.trim() || "Task failed"
        : settlement.error;

    const webPush = getWebPush();
    if (interrupted) {
      webPush?.clearAutomationOwnedSessionTurn?.(record.taskId, record.runId);
    } else if (recordedOutcome === "succeeded") {
      webPush?.notifyAutomationEvent({
        kind: "automation_completed",
        runId: record.runId,
        automationTitle: record.automation.title,
        sessionId: record.taskId,
        workspacePath: record.automation.workspacePath,
        ...(record.automation.workspaceIdentity
          ? { workspaceIdentity: record.automation.workspaceIdentity }
          : {}),
        occurredAt: currentNow(),
        ...(settlement.terminalAt !== undefined
          ? { sessionTerminalAt: settlement.terminalAt }
          : {}),
      });
    } else {
      notifyAutomationFailed({
        automation: record.automation,
        runId: record.runId,
        detail: recordedError,
        sessionId: record.taskId,
        sessionTerminalAt: settlement.terminalAt,
      });
    }

    void (async () => {
      await recordRunOutcomeBestEffort({
        runId: record.runId,
        automationId: record.automation.automationId,
        workspaceKey: record.workspaceKey,
        scheduledAt: record.scheduledAt,
        trigger: record.trigger,
        outcome: recordedOutcome,
        error: recordedError,
      });
      if (record.trigger === "manual") {
        try {
          await repo.releaseManualClaim(record.automation.automationId, record.workspaceKey);
        } catch (error) {
          log.warn(
            `释放 manual automation claim 失败 automation=${record.automation.automationId} runId=${record.runId}`,
            error,
          );
        }
      }
      requestTick();
    })();

    void Promise.resolve(
      record.taskService.setTaskUnread({
        taskId: record.taskId,
        workspacePath: record.automation.workspacePath,
        ...(record.automation.workspaceIdentity
          ? { workspaceIdentity: record.automation.workspaceIdentity }
          : {}),
        unread: true,
      }),
    ).catch(() => undefined);
  };

  const trackRunOutcome = (params: {
    taskService: StandaloneAutomationTaskServicePort;
    automation: ZCodeAutomation;
    taskId: string;
    runId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: ZCodeAutomationTrigger;
  }): string => {
    const subscriptionKey = `${params.taskId}\u0000${params.runId}`;
    disposeRunSubscription(subscriptionKey);
    void recordRunOutcomeBestEffort({
      runId: params.runId,
      automationId: params.automation.automationId,
      workspaceKey: params.workspaceKey,
      scheduledAt: params.scheduledAt,
      trigger: params.trigger,
      outcome: "running",
    });

    const disposable = params.taskService.onDynamicTaskTerminalOutcome(params.taskId)((result) => {
      if (result.inputId !== params.runId) return;
      settleActiveRun(params.runId, {
        outcome: result.outcome,
        error: result.error,
        interrupted: result.interrupted,
        terminalAt: result.terminalAt,
      });
    });

    const heartbeatTimer =
      params.trigger === "manual"
        ? setInterval(() => {
            void repo
              .touchManualClaim(params.automation.automationId, params.workspaceKey)
              .catch((error) => {
                log.warn(
                  `续租 manual automation claim 失败 automation=${params.automation.automationId} runId=${params.runId}`,
                  error,
                );
              });
          }, manualClaimHeartbeatMs)
        : null;
    heartbeatTimer?.unref?.();

    const settlementTimer =
      runSettlementTimeoutMs > 0
        ? setTimeout(() => {
            settleActiveRun(params.runId, {
              outcome: "failed",
              error: "Automation run timed out",
            });
          }, runSettlementTimeoutMs)
        : null;
    settlementTimer?.unref?.();

    const dispose = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (settlementTimer) clearTimeout(settlementTimer);
      disposable.dispose();
    };
    const subscriptionHandle = {
      dispose() {
        dispose();
      },
    };
    runSubscriptions.set(subscriptionKey, subscriptionHandle);
    activeRuns.set(params.runId, {
      runId: params.runId,
      automation: params.automation,
      taskService: params.taskService,
      workspaceKey: params.workspaceKey,
      taskId: params.taskId,
      trigger: params.trigger,
      scheduledAt: params.scheduledAt,
      startedAt: currentNow(),
      settled: false,
      disposeSubscription: () => disposeRunSubscription(subscriptionKey),
    });
    return subscriptionKey;
  };

  const executeDispatch = async (params: {
    automation: ZCodeAutomation;
    runId: string;
    trigger: ZCodeAutomationTrigger;
    scheduledAt: number | null;
    fixedModelSelection?: ModelSelection;
    fromQueue?: boolean;
  }): Promise<void> => {
    const { automation, runId, trigger, scheduledAt } = params;
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: automation.workspacePath,
      workspaceIdentity: automation.workspaceIdentity,
    });
    const claimEntry: ClaimEntry = {
      automationId: automation.automationId,
      workspaceKey,
      trigger,
    };
    inFlightClaims.set(runId, claimEntry);

    let subscriptionKey: string | null = null;
    let resolvedTaskId: string | undefined;
    let markedTurnOwnership = false;

    try {
      if (disposed) {
        throw new Error("Standalone automation runner is closed.");
      }
      if (hasActiveRunForAutomation(automation.automationId, workspaceKey)) {
        if (trigger === "schedule" || params.fromQueue) {
          await releaseClaimBestEffort(runId, claimEntry);
          return;
        }
        throw new Error("Automation is already running.");
      }
      const { taskService, modelSelectionService, botsService } = resolveServices(automation);
      const existingRun = trigger === "schedule" ? await repo.getRun(runId) : null;
      const resolvedSelection = await resolveSubmissionModelSelection({
        selection: params.fixedModelSelection ?? automation.modelSelection,
        fixedSelection: params.fixedModelSelection ?? existingRun?.modelSelection,
        readSelection: () =>
          repo.getModelSelectionForDispatch(automation.automationId, workspaceKey),
        modelSelectionService,
      });
      const submissionModelSelection = await repo.fixRunModelSelection(runId, resolvedSelection);

      const promptTraceId = runId as TraceId;
      if (automation.targetTaskId) {
        if (hasActiveRunForTask(workspaceKey, automation.targetTaskId)) {
          throw new Error("Target session is currently busy.");
        }
        if (taskService.listActiveTaskIds) {
          const activeTaskIds = await taskService.listActiveTaskIds({
            workspacePath: automation.workspacePath,
            workspaceIdentity: automation.workspaceIdentity,
          });
          if (activeTaskIds.includes(automation.targetTaskId)) {
            throw new Error("Target session is currently busy.");
          }
        }
        const resumed = await taskService.resumeTask({
          taskId: automation.targetTaskId,
          workspacePath: automation.workspacePath,
          workspaceIdentity: automation.workspaceIdentity,
          additionalDirectories: automation.additionalDirectories,
          model: formatModelPickerValue(submissionModelSelection),
          thoughtLevel: submissionModelSelection.options?.reasoningLevel,
          automationId: automation.automationId,
        });
        if ((resumed as { status?: unknown } | null | undefined)?.status === "running") {
          throw new Error("Target session is currently busy.");
        }
        resolvedTaskId = automation.targetTaskId;
        await applyConfigToExistingTask({
          taskService,
          taskId: resolvedTaskId,
          traceId: promptTraceId,
          modelSelection: submissionModelSelection,
          mode: automation.mode,
        });
      } else {
        const created = await taskService.createTask({
          projectId: automation.projectId,
          workspacePath: automation.workspacePath,
          workspaceIdentity: automation.workspaceIdentity,
          additionalDirectories: automation.additionalDirectories,
          model: formatModelPickerValue(submissionModelSelection),
          mode: automation.mode,
          thoughtLevel: submissionModelSelection.options?.reasoningLevel,
          automationId: automation.automationId,
        });
        resolvedTaskId = created.taskId;
      }

      await watchBotDeliveryBestEffort({
        botsService,
        repo,
        log,
        automation,
        workspaceKey,
        runId: promptTraceId,
        taskId: resolvedTaskId,
      });

      getWebPush()?.markAutomationOwnedSessionTurn?.(resolvedTaskId, runId);
      markedTurnOwnership = true;

      subscriptionKey = trackRunOutcome({
        taskService,
        automation,
        taskId: resolvedTaskId,
        runId,
        workspaceKey,
        scheduledAt,
        trigger,
      });

      await taskService.sendPrompt({
        taskId: resolvedTaskId,
        traceId: promptTraceId,
        content: automation.prompt,
        clientMode: "desktop-continuous",
        automationId: automation.automationId,
      });

      const dispatchedAt = currentNow();
      if (trigger === "manual") {
        // manual claim 必须保留到真实 turn 终态（仅标记 dispatched）。
        try {
          await repo.markManualRunDispatched({
            runId,
            sessionId: resolvedTaskId,
            dispatchedAt,
          });
        } catch (error) {
          log.warn(
            `回写 manual automation dispatched 状态失败 automation=${automation.automationId} runId=${runId}`,
            error,
          );
        }
      } else {
        inFlightClaims.delete(runId);
        await repo.markRunDispatch({
          runId,
          dispatchStatus: "dispatched",
          sessionId: resolvedTaskId,
        });
        const latest = await repo.get(automation.automationId, workspaceKey);
        const nextRunAt = latest ? cron.computeNextRunAt(latest, dispatchedAt) : null;
        await repo.markDispatched(automation.automationId, { dispatchedAt, nextRunAt });
      }
    } catch (error) {
      activeRuns.delete(runId);
      if (subscriptionKey) {
        disposeRunSubscription(subscriptionKey);
      }
      if (markedTurnOwnership && resolvedTaskId) {
        getWebPush()?.clearAutomationOwnedSessionTurn?.(resolvedTaskId, runId);
      }

      const errorMessage = formatErrorMessage(error);
      await recordDispatchFailureBestEffort({
        repo,
        log,
        runId,
        automationId: automation.automationId,
        workspaceKey,
        scheduledAt,
        trigger,
        resolvedTaskId,
        errorMessage,
      });

      if (trigger === "manual") {
        await releaseClaimBestEffort(runId, {
          automationId: automation.automationId,
          workspaceKey,
          trigger: "manual",
        });
        notifyAutomationFailed({
          automation,
          runId,
          detail: errorMessage,
          sessionId: resolvedTaskId,
        });
        throw error;
      }

      inFlightClaims.delete(runId);
      const failedAt = currentNow();
      const kind = isPermanentDispatchError(error) ? "permanent" : "transient";
      const latest = await repo.get(automation.automationId, workspaceKey).catch(() => null);
      const targetAutomation = latest ?? automation;
      const nextRunAt = cron.computeNextRunAt(targetAutomation, failedAt);
      await repo
        .markDispatchFailed(automation.automationId, {
          failedAt,
          error: errorMessage,
          kind,
          nextRunAt,
        })
        .catch((failError) => {
          log.warn(
            `标记 standalone automation 派发失败重试失败 automation=${automation.automationId} runId=${runId}`,
            failError,
          );
        });

      const isTerminalFailure =
        kind === "permanent" || targetAutomation.dispatchAttempts + 1 >= DISPATCH_MAX_ATTEMPTS;
      if (isTerminalFailure) {
        notifyAutomationFailed({
          automation: targetAutomation,
          runId,
          detail: errorMessage,
          sessionId: resolvedTaskId,
        });
      }
    }
  };

  const trackActiveDispatch = (promise: Promise<void>): Promise<void> => {
    activeDispatches.add(promise);
    return promise.finally(() => {
      activeDispatches.delete(promise);
    });
  };

  const reconcileStaleActiveRuns = async (now: number): Promise<void> => {
    for (const record of Array.from(activeRuns.values())) {
      if (disposed || record.settled) continue;
      if (now - record.startedAt < reconcileGraceMs) continue;
      if (!record.taskService.getTaskMeta) continue;
      try {
        const meta = await record.taskService.getTaskMeta({
          taskId: record.taskId,
          workspacePath: record.automation.workspacePath,
          workspaceIdentity: record.automation.workspaceIdentity,
        });
        if (!meta || record.settled || disposed) continue;
        if (meta.status === "completed") {
          settleActiveRun(record.runId, { outcome: "succeeded" });
        } else if (meta.status === "error") {
          settleActiveRun(record.runId, {
            outcome: "failed",
            error: meta.lastError?.message?.trim() || "Task failed",
          });
        }
      } catch (error) {
        log.warn(
          `对账 standalone automation run 状态失败 automation=${record.automation.automationId} runId=${record.runId}`,
          error,
        );
      }
    }
  };

  const handleClaimedScheduled = async (
    automation: ZCodeAutomation,
    pendingKey: string,
  ): Promise<void> => {
    const now = currentNow();
    const scheduledAt = automation.nextRunAt ?? automation.retryAt ?? now;
    const runId = `${automation.automationId}:${scheduledAt}`;
    const workspaceKey = resolveWorkspaceKey({
      workspacePath: automation.workspacePath,
      workspaceIdentity: automation.workspaceIdentity,
    });
    const isRetry = automation.dispatchAttempts > 0;
    const missed =
      !isRetry && automation.nextRunAt != null && automation.nextRunAt <= now - misfireGraceMs;
    if (missed) {
      pendingClaimedItems.delete(pendingKey);
      const finalize = cron.isOneShotAutomation(automation);
      const nextRunAt = finalize ? null : cron.computeNextRunAt(automation, now);
      await repo.skipAndReschedule({
        automationId: automation.automationId,
        runId,
        workspaceKey,
        scheduledAt,
        reason: "computer_asleep_or_app_not_running",
        nextRunAt,
        finalize,
      });
      log.info(
        `skip missed standalone automation=${automation.automationId} scheduledAt=${scheduledAt}`,
      );
      return;
    }

    await repo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey,
      scheduledAt,
      trigger: "schedule",
    });
    const dispatchPromise = executeDispatch({
      automation,
      runId,
      trigger: "schedule",
      scheduledAt,
      fromQueue: true,
    });
    pendingClaimedItems.delete(pendingKey);
    await trackActiveDispatch(dispatchPromise);
  };

  const tick = async (): Promise<void> => {
    if (disposed || !ready || ticking) return;
    ticking = true;
    try {
      do {
        tickRequested = false;
        try {
          await reconcileStaleActiveRuns(currentNow());
          const claimed = await repo.claimDue(currentNow());
          const claimedKeys = claimed.map((automation, index) => {
            const key = `schedule:${automation.automationId}:${index}:${currentNow()}`;
            pendingClaimedItems.set(key, {
              automationId: automation.automationId,
              workspaceKey: resolveWorkspaceKey({
                workspacePath: automation.workspacePath,
                workspaceIdentity: automation.workspaceIdentity,
              }),
              trigger: "schedule",
            });
            return { automation, key };
          });
          for (const { automation, key } of claimedKeys) {
            if (disposed) break;
            try {
              await handleClaimedScheduled(automation, key);
            } catch (error) {
              pendingClaimedItems.delete(key);
              throw error;
            }
          }
          const manualRuns = await repo.claimManualRuns(currentNow());
          const manualKeys = manualRuns.map((entry, index) => {
            const key = `manual:${entry.run.runId}:${index}`;
            pendingClaimedItems.set(key, {
              automationId: entry.automation.automationId,
              workspaceKey: resolveWorkspaceKey({
                workspacePath: entry.automation.workspacePath,
                workspaceIdentity: entry.automation.workspaceIdentity,
              }),
              trigger: "manual",
            });
            return { entry, key };
          });
          for (const { entry, key } of manualKeys) {
            if (disposed) break;
            const dispatchPromise = executeDispatch({
              automation: entry.automation,
              runId: entry.run.runId,
              trigger: "manual",
              scheduledAt: entry.run.scheduledAt ?? null,
              fixedModelSelection: entry.run.modelSelection,
              fromQueue: true,
            });
            pendingClaimedItems.delete(key);
            await trackActiveDispatch(dispatchPromise).catch((error) => {
              log.warn(
                `queued manual standalone automation failed automation=${entry.automation.automationId} runId=${entry.run.runId}`,
                error,
              );
            });
          }
        } catch (error) {
          log.error("standalone automation tick failed", error);
        }
      } while (tickRequested && !disposed);
    } finally {
      ticking = false;
    }
  };

  const requestTick = (): void => {
    if (disposed) return;
    if (!ready || ticking) {
      tickRequested = true;
      return;
    }
    void tick();
  };

  return {
    async start(services?: ServiceCollection): Promise<void> {
      if (disposed) return;
      if (services) {
        attachedServices = services;
      }
      attachAgentServiceListener(options.agentService);
      attachAgentServiceListener(attachedServices?.getOptional(IZCodeAgentService));
      await repo.ensureReady?.();
      if (disposed) return;
      ready = true;
      pollTimer = setInterval(requestTick, pollIntervalMs);
      pollTimer.unref?.();
      await tick();
    },

    wake(): void {
      requestTick();
    },

    canDispatchManualRun(): boolean {
      return !disposed && (Boolean(attachedServices) || Boolean(options.resolveTargetServices));
    },

    async dispatchManualRun(params: {
      automation: ZCodeAutomation;
      run: ZCodeAutomationRun;
    }): Promise<void> {
      if (disposed) {
        throw new Error("Standalone automation runner is closed.");
      }
      attachAgentServiceListener(options.agentService);
      await trackActiveDispatch(
        executeDispatch({
          automation: params.automation,
          runId: params.run.runId,
          trigger: "manual",
          scheduledAt: params.run.scheduledAt ?? null,
          fixedModelSelection: params.run.modelSelection,
        }),
      );
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        disposed = true;
        ready = false;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        while (runtimeExitedDisposables.length > 0) {
          runtimeExitedDisposables.pop()?.dispose();
        }
        subscribedAgentServices.clear();
        activeRuns.clear();
        for (const key of Array.from(runSubscriptions.keys())) {
          disposeRunSubscription(key);
        }
        while (activeDispatches.size > 0) {
          await Promise.allSettled(Array.from(activeDispatches));
        }
        for (const [key, claim] of Array.from(pendingClaimedItems.entries())) {
          pendingClaimedItems.delete(key);
          await releaseClaimBestEffort(key, claim);
        }
        for (const [runId, claim] of Array.from(inFlightClaims.entries())) {
          await releaseClaimBestEffort(runId, claim);
        }
        if (ownsRepo) {
          try {
            repo.close?.();
          } catch {
            // ignore
          }
        }
      })();
      return closePromise;
    },
  };
}
