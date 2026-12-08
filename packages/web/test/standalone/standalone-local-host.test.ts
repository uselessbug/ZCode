import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { WebSocket } from "ws";
import { Emitter } from "../../../rpc/src/index.js";
import {
  IMemoryService,
  IProjectService,
  IProviderSettingsService,
  ISettingService,
  IZCodeAgentService,
  IZCodeTaskService,
  PROJECT_MEMORY_FILE_CHANGED_ERROR_CODE,
  ServiceCollection,
  type ITerminalService,
} from "../../../services/src/index.js";
import {
  createStandaloneTerminalOwners,
  createStandaloneWebHostServices,
  disposeServiceResourcesAndWait,
  getDataBaseDir,
  setDataBaseDir,
} from "../../../services/src/node.js";
import { createMemoryService } from "../../../services/src/memory/memoryService.js";
import {
  createProjectDataPort,
  createProjectService,
} from "../../../services/src/project/index.js";
import { createHttpServer } from "../../../server/src/http.js";
import { TaskIndexRepo } from "../../../services/src/session/taskIndexRepo.js";

function getListeningPort(server: ReturnType<typeof createHttpServer>): number {
  const address = server.address() as AddressInfo | null;
  assert.ok(address && typeof address === "object", "HTTP server must bind to an address");
  return address.port;
}

async function waitForListening(server: ReturnType<typeof createHttpServer>): Promise<number> {
  if (!server.listening) {
    await once(server, "listening");
  }
  return getListeningPort(server);
}

async function closeHttpServer(server: ReturnType<typeof createHttpServer>): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

type WsAttemptResult =
  | { kind: "open"; socket: WebSocket }
  | { kind: "http-error"; statusCode: number };

function attemptWebSocket(url: string, headers: Record<string, string>): Promise<WsAttemptResult> {
  return new Promise((resolveAttempt, rejectAttempt) => {
    const socket = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      socket.terminate();
      rejectAttempt(new Error(`WebSocket handshake timed out for ${url}`));
    }, 5_000);
    socket.once("open", () => {
      clearTimeout(timer);
      resolveAttempt({ kind: "open", socket });
    });
    socket.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      res.resume();
      socket.terminate();
      resolveAttempt({ kind: "http-error", statusCode: res.statusCode ?? 0 });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      rejectAttempt(error);
    });
  });
}

async function closeWebSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  const closed = once(socket, "close");
  socket.close();
  await closed;
}

function createAgentStubSource(): string {
  return `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const deletedSessions = new Set();
const pendingReverse = new Map();
let nextReverseId = 1;

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
}

function requestHost(method, params) {
  const id = "stub-rev-" + nextReverseId++;
  return new Promise((resolve, reject) => {
    pendingReverse.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const entry = pendingReverse.get(msg.id);
    if (entry) {
      pendingReverse.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || "RPC error"));
      else entry.resolve(msg.result);
    }
    return;
  }
  if (msg.id === undefined) return;
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolName: "ZCode Protocol",
        protocolVersion: 1,
        capabilities: { v4: true, v4Topics: true },
      },
    });
    return;
  }
  if (method === "runtime/capabilities") {
    send({
      id,
      result: { v4: true, sessionLifecycleWorkspace: true, sessionWorkspaceRouting: true },
    });
    return;
  }
  if (method === "provider/refreshRegistry") {
    send({ id, result: { refreshed: true } });
    return;
  }
  if (method === "provider/updateAccountConfig") {
    send({
      id,
      result: {
        receivedRevision: params?.revision ?? "rev-1",
        providerCount: Array.isArray(params?.providers) ? params.providers.length : 0,
        status: "received",
      },
    });
    return;
  }
  if (method === "workspace/updateInteractionPreferences") {
    send({
      id,
      result: {
        workspace: params?.workspace,
        askUserQuestionAutoResolutionEnabled: params?.askUserQuestionAutoResolutionEnabled ?? true,
        snoozedInteractionCount: 0,
      },
    });
    return;
  }
  if (method === "workspace/updateModelIoPreferences") {
    send({
      id,
      result: {
        workspace: params?.workspace,
        fullRetentionEnabled: params?.fullRetentionEnabled ?? false,
        updatedSessionCount: 0,
      },
    });
    return;
  }
  if (
    method === "workspace/updateOffPeakToolPolicy" ||
    method === "workspace/updateDynamicWorkflowPolicy"
  ) {
    send({ id, result: { workspace: params?.workspace, enabled: false } });
    return;
  }
  if (method === "v4/conversation/subscribe") {
    send({
      id,
      result: { ack: { subscriptionId: "sub-1", mode: "snapshot", logEpoch: "epoch-1" } },
    });
    return;
  }
  if (method === "v4/sessionsIndex/reconcile") {
    const logPath = process.env.ZCODE_STUB_REPLY_LANGUAGE_LOG;
    void (async () => {
      if (logPath) {
        const reply = await requestHost("session/readReplyLanguage", {
          sessionId: "probe-session-1",
        });
        appendFileSync(logPath, JSON.stringify({ language: reply?.language ?? null }) + "\\n");
      }
      send({ id, result: { sessions: [] } });
    })().catch((error) => {
      send({ id, error: { code: -32603, message: String(error) } });
    });
    return;
  }
  if (method === "v4/command") {
    if (params?.envelope?.type === "deleteSession") {
      deletedSessions.add(params.envelope.sessionId);
    }
    send({
      id,
      result: { status: "accepted", commandId: params?.commandId ?? "cmd-1", revisionAtDecision: 1 },
    });
    return;
  }
  if (method === "v4/storage/sessionData/deletionExecute") {
    deletedSessions.add(params.sessionId);
    send({
      id,
      result: {
        sessionId: params.sessionId,
        status: "deleted",
        sessionIds: [params.sessionId],
        retainedArtifacts: 0,
      },
    });
    return;
  }
  if (method === "session/list" || method === "v4/session/list") {
    send({ id, result: { sessions: [] } });
    return;
  }
  send({ id, result: {} });
});
`;
}

function createFakeTerminalService(): {
  service: ITerminalService;
  liveIds: Set<string>;
  emitExit: (id: string, code?: number) => void;
} {
  let seq = 0;
  const liveIds = new Set<string>();
  const dataEmitters = new Map<string, Emitter<string>>();
  const exitEmitters = new Map<string, Emitter<number>>();

  const service: ITerminalService = {
    async create(params) {
      const id = `term-${++seq}-${params?.cwd ?? "default"}`;
      liveIds.add(id);
      dataEmitters.set(id, new Emitter<string>());
      exitEmitters.set(id, new Emitter<number>());
      return { id };
    },
    async write() {},
    async resize() {},
    async dispose({ id }) {
      liveIds.delete(id);
      dataEmitters.get(id)?.dispose();
      exitEmitters.get(id)?.dispose();
      dataEmitters.delete(id);
      exitEmitters.delete(id);
    },
    async listTerminalIdsUnderPath() {
      return Array.from(liveIds);
    },
    onDynamicData(id) {
      return dataEmitters.get(id)?.event ?? Emitter.prototype.event;
    },
    onDynamicExit(id) {
      return exitEmitters.get(id)?.event ?? (() => ({ dispose() {} }));
    },
  };

  return {
    service,
    liveIds,
    emitExit(id, code = 0) {
      liveIds.delete(id);
      exitEmitters.get(id)?.fire(code);
    },
  };
}

describe("standalone-local-host", () => {
  const tempRoots: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  after(async () => {
    await Promise.all(tempRoots.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("serves static asset MIME types and disables SPA fallback under static prefixes", async () => {
    const root = await makeTempDir("zcode-http-static-");
    const staticRoot = join(root, "web");
    await mkdir(join(staticRoot, "assets"), { recursive: true });
    await mkdir(join(staticRoot, "pdfjs", "cmaps"), { recursive: true });
    await writeFile(
      join(staticRoot, "index.html"),
      "<!doctype html><html><body>spa-shell</body></html>",
    );
    await writeFile(join(staticRoot, "assets", "pdf.worker.min.mjs"), "export default {};\n");
    await writeFile(
      join(staticRoot, "pdfjs", "cmaps", "Adobe-GB1-UCS2.bcmap"),
      Buffer.from([0x01, 0x02, 0x03]),
    );
    await writeFile(join(staticRoot, "assets", "font.ttf"), Buffer.from([0x00, 0x01, 0x00, 0x00]));
    await writeFile(join(staticRoot, "assets", "notify.mp3"), Buffer.from([0x49, 0x44, 0x33]));
    await writeFile(
      join(staticRoot, "assets", "parser.wasm"),
      Buffer.from([0x00, 0x61, 0x73, 0x6d]),
    );

    const server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      staticRoot,
      spaFallback: true,
    });
    try {
      const port = await waitForListening(server);
      const base = `http://127.0.0.1:${port}`;

      const mimeExpectations: Array<[string, string]> = [
        ["/assets/pdf.worker.min.mjs", "text/javascript; charset=utf-8"],
        ["/pdfjs/cmaps/Adobe-GB1-UCS2.bcmap", "application/octet-stream"],
        ["/assets/font.ttf", "font/ttf"],
        ["/assets/notify.mp3", "audio/mpeg"],
        ["/assets/parser.wasm", "application/wasm"],
      ];
      for (const [pathname, expectedType] of mimeExpectations) {
        const res = await fetch(`${base}${pathname}`);
        assert.equal(res.status, 200, `${pathname} must return 200`);
        assert.equal(res.headers.get("content-type"), expectedType, `${pathname} content-type`);
        await res.arrayBuffer();
      }

      for (const missingPath of [
        "/assets/missing.mjs",
        "/pdfjs/missing.bcmap",
        "/material-icons/missing.svg",
        "/zcode-push-sw.js",
      ]) {
        const res = await fetch(`${base}${missingPath}`);
        assert.equal(res.status, 404, `${missingPath} must return 404 without SPA fallback`);
        await res.arrayBuffer();
      }

      const routeRes = await fetch(`${base}/projects/demo/tasks/123`);
      assert.equal(routeRes.status, 200);
      assert.equal(routeRes.headers.get("content-type"), "text/html; charset=utf-8");
      assert.match(await routeRes.text(), /spa-shell/);
    } finally {
      await closeHttpServer(server);
    }
  });

  it("enforces same-origin CSWSH checks on /ws and sets Secure cookie under X-Forwarded-Proto: https", async () => {
    const token = "standalone-ws-token-1234";
    const server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      authToken: token,
      authRequired: true,
      localHostMode: true,
    });

    try {
      const port = await waitForListening(server);
      const httpBase = `http://127.0.0.1:${port}`;
      const wsUrl = `ws://127.0.0.1:${port}/ws`;

      const httpsInfoRes = await fetch(
        `${httpBase}/api/server-info?token=${encodeURIComponent(token)}`,
        {
          headers: {
            Host: "work.ub32.eu.org",
            "X-Forwarded-Proto": "https",
          },
        },
      );
      assert.equal(httpsInfoRes.status, 200);
      const httpsCookie = httpsInfoRes.headers.get("set-cookie") ?? "";
      assert.match(httpsCookie, /zcode_lite_token=standalone-ws-token-1234/);
      assert.match(httpsCookie, /; Secure(?=$|;)/);
      await httpsInfoRes.arrayBuffer();

      const httpInfoRes = await fetch(
        `${httpBase}/api/server-info?token=${encodeURIComponent(token)}`,
        {
          headers: {
            Host: "127.0.0.1:" + String(port),
          },
        },
      );
      assert.equal(httpInfoRes.status, 200);
      const httpCookie = httpInfoRes.headers.get("set-cookie") ?? "";
      assert.doesNotMatch(httpCookie, /; Secure(?=$|;)/);
      await httpInfoRes.arrayBuffer();

      const crossOrigin = await attemptWebSocket(wsUrl, {
        Host: "work.ub32.eu.org",
        "X-Forwarded-Proto": "https",
        Cookie: `zcode_lite_token=${token}`,
        Origin: "https://magpie.ub32.eu.org",
      });
      assert.equal(crossOrigin.kind, "http-error");
      assert.equal(crossOrigin.statusCode, 403);

      const missingOriginWithCookie = await attemptWebSocket(wsUrl, {
        Host: "work.ub32.eu.org",
        "X-Forwarded-Proto": "https",
        Cookie: `zcode_lite_token=${token}`,
      });
      assert.equal(missingOriginWithCookie.kind, "http-error");
      assert.equal(missingOriginWithCookie.statusCode, 403);

      const sameOrigin = await attemptWebSocket(wsUrl, {
        Host: "work.ub32.eu.org",
        "X-Forwarded-Proto": "https",
        Cookie: `zcode_lite_token=${token}`,
        Origin: "https://work.ub32.eu.org",
      });
      assert.equal(sameOrigin.kind, "open");
      await closeWebSocket(sameOrigin.socket);

      const cliBearer = await attemptWebSocket(wsUrl, {
        Authorization: `Bearer ${token}`,
      });
      assert.equal(cliBearer.kind, "open");
      await closeWebSocket(cliBearer.socket);
    } finally {
      await closeHttpServer(server);
    }
  });

  it("supports native local standalone web host lifecycle end-to-end in isolated directories", async () => {
    const tempRoot = await makeTempDir("zcode-local-host-services-");
    const dataBaseDir = join(tempRoot, "data-base");
    const workspaceRoot = join(tempRoot, "workspace-root");
    const extraRootA = join(tempRoot, "extra-root-a");
    const extraRootB = join(tempRoot, "extra-root-b");
    const stubWorkerPath = join(tempRoot, "agent-stub.mjs");
    const replyLanguageLogPath = join(tempRoot, "reply-language.ndjson");

    await Promise.all([
      mkdir(dataBaseDir, { recursive: true }),
      mkdir(workspaceRoot, { recursive: true }),
      mkdir(extraRootA, { recursive: true }),
      mkdir(extraRootB, { recursive: true }),
      writeFile(stubWorkerPath, createAgentStubSource(), "utf8"),
      writeFile(replyLanguageLogPath, "", "utf8"),
    ]);

    const prevEnv = {
      dataBaseDir: getDataBaseDir(),
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      ZCODE_DATA_BASE_DIR: process.env.ZCODE_DATA_BASE_DIR,
      ZCODE_DEFAULT_WORKSPACE_DIR: process.env.ZCODE_DEFAULT_WORKSPACE_DIR,
      ZCODE_AGENT_SERVER_COMMAND: process.env.ZCODE_AGENT_SERVER_COMMAND,
      ZCODE_AGENT_SERVER_ARGS_JSON: process.env.ZCODE_AGENT_SERVER_ARGS_JSON,
      ZCODE_STUB_REPLY_LANGUAGE_LOG: process.env.ZCODE_STUB_REPLY_LANGUAGE_LOG,
    };

    setDataBaseDir(dataBaseDir);
    process.env.HOME = dataBaseDir;
    process.env.USERPROFILE = dataBaseDir;
    process.env.ZCODE_DATA_BASE_DIR = dataBaseDir;
    process.env.ZCODE_DEFAULT_WORKSPACE_DIR = workspaceRoot;
    process.env.ZCODE_AGENT_SERVER_COMMAND = process.execPath;
    process.env.ZCODE_AGENT_SERVER_ARGS_JSON = JSON.stringify([stubWorkerPath]);
    process.env.ZCODE_STUB_REPLY_LANGUAGE_LOG = replyLanguageLogPath;

    let host: Awaited<ReturnType<typeof createStandaloneWebHostServices>> | undefined;
    try {
      const builtinConfigPath = resolve(
        import.meta.dirname,
        "../../../../config/provider/zcode-builtin.test.json",
      );
      let browserListCalls = 0;
      host = await createStandaloneWebHostServices({
        zcodeBuiltinProviderConfigFilePath: builtinConfigPath,
        credentialCipherProvider: { encrypt: async (v) => v, decrypt: async (v) => v },
        defaultWorkspaceRoot: workspaceRoot,
        browserControlExecutor: {
          list: async () => {
            browserListCalls += 1;
            return [];
          },
          execute: async () => ({ ok: false }),
        },
      });
      assert.equal(host.workspaceIdentityMapper, undefined);

      const projectService = host.services.get(IProjectService);
      const taskService = host.services.get(IZCodeTaskService);
      const agentService = host.services.get(IZCodeAgentService);
      const memoryService = host.services.get(IMemoryService);
      const settingService = host.services.get(ISettingService);

      // 1) Zero-root project -> lazy workspace creation -> multi-root edit -> clear back to 0 roots
      const zeroRootProject = await projectService.saveProject({
        name: "Zero Root Project",
        roots: [],
      });
      assert.deepEqual(zeroRootProject.roots, []);

      const preparedProject = await projectService.prepareSession({
        projectId: zeroRootProject.id,
      });
      const expectedLazyProjectDir = join(workspaceRoot, ".zcode", "workspace", zeroRootProject.id);
      assert.equal(preparedProject.projectId, zeroRootProject.id);
      assert.equal(preparedProject.workspacePath, expectedLazyProjectDir);
      assert.deepEqual(preparedProject.additionalDirectories, []);
      assert.ok((await stat(expectedLazyProjectDir)).isDirectory());

      const multiRootProject = await projectService.saveProject({
        id: zeroRootProject.id,
        roots: [extraRootA, extraRootB],
      });
      assert.deepEqual(
        multiRootProject.roots.map((r) => r.rootPath),
        [extraRootA, extraRootB],
      );
      const preparedMulti = await projectService.prepareSession({
        projectId: zeroRootProject.id,
      });
      assert.equal(preparedMulti.workspacePath, extraRootA);
      assert.deepEqual(preparedMulti.additionalDirectories, [extraRootB]);

      const clearedProject = await projectService.saveProject({
        id: zeroRootProject.id,
        roots: [],
      });
      assert.deepEqual(clearedProject.roots, []);

      // 2) Draft workspace idempotency & reuseDraft missing guard
      const draftId = randomUUID();
      const expectedDraftDir = join(workspaceRoot, ".zcode", "conversations", `draft-${draftId}`);
      const firstDraft = await projectService.prepareSession({ draftId });
      const secondDraft = await projectService.prepareSession({ draftId });
      assert.equal(firstDraft.projectId, null);
      assert.equal(firstDraft.workspacePath, expectedDraftDir);
      assert.equal(secondDraft.workspacePath, expectedDraftDir);
      assert.ok((await stat(expectedDraftDir)).isDirectory());

      const missingDraftId = randomUUID();
      await assert.rejects(
        projectService.prepareSession({ draftId: missingDraftId, reuseDraft: true }),
        /project\.draft-workspace-missing/,
      );

      // 3) Archived no-project session permanent deletion cleans empty draft dir only when unreferenced
      const emptyDraftId = randomUUID();
      const sharedDraftId = randomUUID();
      const nonEmptyDraftId = randomUUID();
      const emptyDraftPrep = await projectService.prepareSession({ draftId: emptyDraftId });
      const sharedDraftPrep = await projectService.prepareSession({ draftId: sharedDraftId });
      const nonEmptyDraftPrep = await projectService.prepareSession({ draftId: nonEmptyDraftId });
      await writeFile(join(nonEmptyDraftPrep.workspacePath, "user-note.txt"), "keep me\n", "utf8");

      const repo = new TaskIndexRepo(undefined, "local");
      await repo.ensureReady();
      try {
        for (const [taskId, wsPath] of [
          ["task-empty-draft", emptyDraftPrep.workspacePath],
          ["task-shared-draft-1", sharedDraftPrep.workspacePath],
          ["task-shared-draft-2", sharedDraftPrep.workspacePath],
          ["task-non-empty-draft", nonEmptyDraftPrep.workspacePath],
        ] as const) {
          await repo.applyCliFacts({
            meta: {
              taskId,
              traceId: `trace-${taskId}`,
              title: taskId,
              workspacePath: wsPath,
              createdAt: Date.now() - 1_000,
              updatedAt: Date.now() - 1_000,
              mode: "build",
              provider: "glm",
            },
          });
        }
      } finally {
        repo.close();
      }

      await taskService.archiveTask({
        taskId: "task-empty-draft",
        workspacePath: emptyDraftPrep.workspacePath,
      });
      const delEmpty = await taskService.permanentlyDeleteArchivedTask({
        taskId: "task-empty-draft",
        workspacePath: emptyDraftPrep.workspacePath,
      });
      assert.equal(delEmpty.status, "deleted");
      await assert.rejects(stat(emptyDraftPrep.workspacePath), { code: "ENOENT" });

      // Shared empty draft directory must stay while another non-deleted task references it
      await taskService.archiveTask({
        taskId: "task-shared-draft-1",
        workspacePath: sharedDraftPrep.workspacePath,
      });
      const delShared1 = await taskService.permanentlyDeleteArchivedTask({
        taskId: "task-shared-draft-1",
        workspacePath: sharedDraftPrep.workspacePath,
      });
      assert.equal(delShared1.status, "deleted");
      assert.ok((await stat(sharedDraftPrep.workspacePath)).isDirectory());

      await taskService.archiveTask({
        taskId: "task-shared-draft-2",
        workspacePath: sharedDraftPrep.workspacePath,
      });
      const delShared2 = await taskService.permanentlyDeleteArchivedTask({
        taskId: "task-shared-draft-2",
        workspacePath: sharedDraftPrep.workspacePath,
      });
      assert.equal(delShared2.status, "deleted");
      await assert.rejects(stat(sharedDraftPrep.workspacePath), { code: "ENOENT" });

      await taskService.archiveTask({
        taskId: "task-non-empty-draft",
        workspacePath: nonEmptyDraftPrep.workspacePath,
      });
      const delNonEmpty = await taskService.permanentlyDeleteArchivedTask({
        taskId: "task-non-empty-draft",
        workspacePath: nonEmptyDraftPrep.workspacePath,
      });
      assert.equal(delNonEmpty.status, "deleted");
      assert.ok((await stat(nonEmptyDraftPrep.workspacePath)).isDirectory());
      assert.equal(
        await readFile(join(nonEmptyDraftPrep.workspacePath, "user-note.txt"), "utf8"),
        "keep me\n",
      );

      // 4) Project memory atomic save & optimistic conflict guard
      const memoryWorkspaceId = "sample-proj-0123456789abcdef";
      const memoryDir = join(
        dataBaseDir,
        ".zcode",
        "cli",
        "memories",
        "projects",
        memoryWorkspaceId,
        "memory",
      );
      const memoryFilePath = join(memoryDir, "MEMORY.md");
      await mkdir(memoryDir, { recursive: true });
      await writeFile(memoryFilePath, "# Project Memory\ninitial\n", "utf8");

      const initialRead = await memoryService.readProjectMemoryFile({
        workspaceId: memoryWorkspaceId,
        fileName: "MEMORY.md",
      });
      const saved = await memoryService.saveProjectMemoryFile({
        workspaceId: memoryWorkspaceId,
        fileName: "MEMORY.md",
        content: "# Project Memory\nupdated atomically\n",
        expectedUpdatedAt: initialRead.updatedAt,
        expectedContentHash: initialRead.contentHash,
      });
      assert.equal(
        await readFile(memoryFilePath, "utf8"),
        "# Project Memory\nupdated atomically\n",
      );
      assert.notEqual(saved.contentHash, initialRead.contentHash);

      await writeFile(memoryFilePath, "# Project Memory\nexternal concurrent write\n", "utf8");
      await assert.rejects(
        memoryService.saveProjectMemoryFile({
          workspaceId: memoryWorkspaceId,
          fileName: "MEMORY.md",
          content: "# Project Memory\nstale overwrite\n",
          expectedUpdatedAt: saved.updatedAt,
          expectedContentHash: saved.contentHash,
        }),
        (error: unknown) =>
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === PROJECT_MEMORY_FILE_CHANGED_ERROR_CODE,
      );
      assert.equal(
        await readFile(memoryFilePath, "utf8"),
        "# Project Memory\nexternal concurrent write\n",
      );

      // 5) replyLanguage setting update & empty-string clear sentinel sync
      const providerSettings = host.services.get(IProviderSettingsService);
      await providerSettings.createPersonalProvider({
        templateId: "zai-standard-api",
        providerName: "Standalone Test Provider",
        initialConfig: {
          access: { type: "api-key", apiKey: "sk-test-standalone-local-host" },
        },
      });
      await taskService.initialize({ workspacePath: extraRootA });
      await settingService.update({ replyLanguage: "日本語" });
      assert.equal((await settingService.get()).replyLanguage, "日本語");
      await agentService.reconcileSessionsIndexV4!({
        workspacePath: extraRootA,
        sessionIds: [],
      });

      await settingService.update({ replyLanguage: "" });
      assert.equal((await settingService.get()).replyLanguage, undefined);
      await agentService.reconcileSessionsIndexV4!({
        workspacePath: extraRootA,
        sessionIds: [],
      });

      const loggedReplies = (await readFile(replyLanguageLogPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { language: string | null });
      assert.deepEqual(loggedReplies, [{ language: "日本語" }, { language: null }]);

      // 6) Standalone-server skips browser ambient list() probing on ordinary chat messages
      await agentService.sendConversationCommandV4({
        workspacePath: extraRootA,
        envelope: {
          commandId: "cmd-ambient-skip-1",
          clientId: "test-client",
          type: "sendText",
          sessionId: "sess-ambient-skip-1",
          payload: { text: "hello plain chat" },
          issuedAt: Date.now(),
        },
      });
      assert.equal(browserListCalls, 0);
    } finally {
      if (host?.services) {
        await disposeServiceResourcesAndWait(host.services);
      }
      setDataBaseDir(prevEnv.dataBaseDir);
      process.env.HOME = prevEnv.HOME;
      process.env.USERPROFILE = prevEnv.USERPROFILE;
      process.env.ZCODE_DATA_BASE_DIR = prevEnv.ZCODE_DATA_BASE_DIR;
      process.env.ZCODE_DEFAULT_WORKSPACE_DIR = prevEnv.ZCODE_DEFAULT_WORKSPACE_DIR;
      process.env.ZCODE_AGENT_SERVER_COMMAND = prevEnv.ZCODE_AGENT_SERVER_COMMAND;
      process.env.ZCODE_AGENT_SERVER_ARGS_JSON = prevEnv.ZCODE_AGENT_SERVER_ARGS_JSON;
      process.env.ZCODE_STUB_REPLY_LANGUAGE_LOG = prevEnv.ZCODE_STUB_REPLY_LANGUAGE_LOG;
    }
  });

  it("enforces per-owner (8) and global (24) PTY limits and releases quota on dispose/exit", async () => {
    const fake = createFakeTerminalService();
    const owners = createStandaloneTerminalOwners({
      onCleanupError(error) {
        throw error;
      },
    });

    try {
      const owner1 = owners.bind({ kind: "fresh" }, fake.service);
      const owner1Ids: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const created = await owner1.service.create({ cwd: "/tmp" });
        owner1Ids.push(created.id);
      }
      await assert.rejects(
        owner1.service.create({ cwd: "/tmp" }),
        /Terminal limit exceeded: maximum 8 active terminals per page/,
      );

      // Disposing one terminal frees its per-owner slot
      await owner1.service.dispose({ id: owner1Ids[0]! });
      const replacement = await owner1.service.create({ cwd: "/tmp" });
      owner1Ids[0] = replacement.id;
      await assert.rejects(
        owner1.service.create({ cwd: "/tmp" }),
        /Terminal limit exceeded: maximum 8 active terminals per page/,
      );

      // Natural process exit also frees the per-owner slot
      fake.emitExit(owner1Ids[1]!, 0);
      const afterExit = await owner1.service.create({ cwd: "/tmp" });
      owner1Ids[1] = afterExit.id;

      // Fill remaining global quota (owner2: 8, owner3: 8 -> total 24)
      const owner2 = owners.bind({ kind: "fresh" }, fake.service);
      const owner3 = owners.bind({ kind: "fresh" }, fake.service);
      for (let i = 0; i < 8; i += 1) {
        await owner2.service.create({ cwd: "/tmp" });
        await owner3.service.create({ cwd: "/tmp" });
      }
      assert.equal(fake.liveIds.size, 24);

      const owner4 = owners.bind({ kind: "fresh" }, fake.service);
      await assert.rejects(
        owner4.service.create({ cwd: "/tmp" }),
        /Terminal limit exceeded: maximum 24 active standalone terminals/,
      );

      // Explicit owner close releases all 8 slots back into the global pool
      owner3.release({ explicitEnd: true });
      await new Promise((resolveTick) => setTimeout(resolveTick, 20));
      assert.equal(fake.liveIds.size, 16);

      const createdAfterClose = await owner4.service.create({ cwd: "/tmp" });
      assert.ok(createdAfterClose.id);
      assert.equal(fake.liveIds.size, 17);
    } finally {
      owners.disposeAll();
    }
  });

  it("blocks URL percent-encoding and duplicate-slash auth bypasses on protected paths", async () => {
    const root = await makeTempDir("zcode-http-auth-bypass-");
    const staticRoot = join(root, "web");
    await mkdir(staticRoot, { recursive: true });
    await writeFile(join(staticRoot, "index.html"), "<html>spa-shell</html>");

    const token = "standalone-bypass-guard-token";
    const server = createHttpServer(new ServiceCollection(), 0, {
      host: "127.0.0.1",
      authToken: token,
      authRequired: true,
      staticRoot,
      spaFallback: true,
    });
    try {
      const port = await waitForListening(server);
      const base = `http://127.0.0.1:${port}`;

      const infoBypassRes = await fetch(`${base}/%61pi/server-info`);
      assert.equal(infoBypassRes.status, 401);
      await infoBypassRes.arrayBuffer();

      const capBypassRes = await fetch(`${base}/%61pi/rpc-host-capability`, { method: "POST" });
      assert.equal(capBypassRes.status, 401);
      await capBypassRes.arrayBuffer();

      const doubleSlashRes = await fetch(`${base}/api//server-info`);
      assert.equal(doubleSlashRes.status, 401);
      await doubleSlashRes.arrayBuffer();

      const wsBypassRes = await fetch(`${base}/%77s`);
      assert.equal(wsBypassRes.status, 401);
      await wsBypassRes.arrayBuffer();

      const malformedRes = await fetch(`${base}/%E0%A4%A`);
      assert.equal(malformedRes.status, 400);
      await malformedRes.arrayBuffer();
    } finally {
      await closeHttpServer(server);
    }
  });

  it("skips shared draft-* directories when measuring and deleting project memory while still purging sessions", async () => {
    const tempRoot = await makeTempDir("zcode-draft-memory-protect-");
    const dataBaseDir = join(tempRoot, "data-base");
    const workspaceRoot = join(tempRoot, "ws-root");
    const realProjectRoot = join(tempRoot, "real-proj");
    const draftConversationsDir = join(workspaceRoot, ".zcode", "conversations", "draft-alpha");
    const draftWorkspaceDir = join(workspaceRoot, ".zcode", "workspace", "draft-beta");
    const sharedMemoryFile = join(
      dataBaseDir,
      ".zcode",
      "cli",
      "memories",
      "projects",
      "conversations-0123456789abcdef",
      "memory",
      "MEMORY.md",
    );
    await Promise.all([
      mkdir(dataBaseDir, { recursive: true }),
      mkdir(realProjectRoot, { recursive: true }),
      mkdir(draftConversationsDir, { recursive: true }),
      mkdir(draftWorkspaceDir, { recursive: true }),
      mkdir(join(sharedMemoryFile, ".."), { recursive: true }),
    ]);
    await writeFile(sharedMemoryFile, "# Shared Non-Project Memory\nkeep\n", "utf8");

    const prevDataBaseDir = getDataBaseDir();
    const prevHome = process.env["HOME"];
    process.env["HOME"] = dataBaseDir;
    setDataBaseDir(dataBaseDir);
    const taskIndexRepo = new TaskIndexRepo(undefined, "local");
    await taskIndexRepo.ensureReady();
    try {
      const measuredDirectories: string[] = [];
      const purgedSessions: string[] = [];
      const purgedMemoryDirectories: string[] = [];

      const projectService = createProjectService({
        repository: () => taskIndexRepo.getProjectRepository(),
        workspaceDirectory: join(workspaceRoot, ".zcode", "workspace"),
        draftWorkspaceDirectory: join(workspaceRoot, ".zcode", "conversations"),
        afterChange: async () => {},
        data: {
          repository: () => taskIndexRepo.getProjectDataRepository(),
          port: createProjectDataPort({
            agent: {
              measure: async ({ sessionIds, directories }) => {
                measuredDirectories.push(...directories.map((d) => d.workspacePath));
                return {
                  sessions: sessionIds.map((sessionId) => ({ sessionId, bytes: 100 })),
                  memory: directories.map((d) => ({
                    workspacePath: d.workspacePath,
                    bytes: 200,
                  })),
                };
              },
              purge: async ({ sessionIds, directories }) => {
                purgedSessions.push(...sessionIds);
                purgedMemoryDirectories.push(...directories.map((d) => d.workspacePath));
                return {
                  deleted: sessionIds.map((sessionId) => ({ sessionId, bytes: 100 })),
                  kept: [],
                  failed: [],
                  memory: directories.map((d) => ({
                    workspacePath: d.workspacePath,
                    bytes: 200,
                  })),
                };
              },
            },
            checkpointDirectory: (wsPath) =>
              join(tempRoot, "checkpoints", encodeURIComponent(wsPath)),
          }),
        },
      });

      for (const [taskId, wsPath] of [
        ["task-draft-conv", draftConversationsDir],
        ["task-draft-ws", draftWorkspaceDir],
      ] as const) {
        await taskIndexRepo.applyCliFacts({
          meta: {
            taskId,
            traceId: `trace-${taskId}`,
            title: taskId,
            workspacePath: wsPath,
            createdAt: Date.now() - 1000,
            updatedAt: Date.now() - 1000,
            mode: "build",
            provider: "glm",
          },
        });
      }

      const project = await projectService.saveProject({
        name: "Real Project",
        roots: [realProjectRoot],
      });
      await projectService.moveTask({
        task: { taskId: "task-draft-conv", workspacePath: draftConversationsDir },
        projectId: project.id,
        addMissingRoot: true,
      });
      await projectService.moveTask({
        task: { taskId: "task-draft-ws", workspacePath: draftWorkspaceDir },
        projectId: project.id,
        addMissingRoot: true,
      });

      const measureResult = await projectService.measureProjectData([project.id]);
      assert.equal(measureResult.projects[0]?.sessions, 2);
      assert.equal(measureResult.projects[0]?.sessionBytes, 200);
      assert.equal(measureResult.projects[0]?.memoryBytes, 200);
      assert.deepEqual(measuredDirectories, [realProjectRoot]);

      await projectService.deleteProject(project.id);
      const deleteResult = await projectService.deleteProjectData(project.id);
      assert.equal(deleteResult.deletedSessions, 2);
      assert.deepEqual(purgedSessions.sort(), ["task-draft-conv", "task-draft-ws"]);
      assert.deepEqual(purgedMemoryDirectories, [realProjectRoot]);
      assert.equal(await readFile(sharedMemoryFile, "utf8"), "# Shared Non-Project Memory\nkeep\n");

      const memoryService = createMemoryService();
      const memoryWorkspaces = await memoryService.listProjectMemories();
      const sharedEntry = memoryWorkspaces.find(
        (entry) => entry.id === "conversations-0123456789abcdef",
      );
      assert.ok(sharedEntry, "conversations-<16hex> shared memory must remain listed");
      assert.equal(sharedEntry.id, "conversations-0123456789abcdef");
      assert.equal(sharedEntry.label, "conversations-0123456789abcdef");
    } finally {
      taskIndexRepo.close();
      setDataBaseDir(prevDataBaseDir);
      if (prevHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = prevHome;
      }
    }
  });
});
