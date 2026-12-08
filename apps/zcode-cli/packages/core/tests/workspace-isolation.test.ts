import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  createTraceId,
  type ModelResult,
} from "@zcode/contracts";
import { createDenyPermissionBroker } from "../src/permission/broker.js";
import { defaultPermissionConfig, PermissionService } from "../src/permission/service.js";
import {
  CROSS_WORKSPACE_READ_RULE_ID,
  DISABLED_DOCKER_HOST_VALUE,
  RUNTIME_READONLY_WHITELIST_ROOTS,
  ZCODE_OPS_WORKSPACE_ROOTS_ENV,
} from "../src/permission/workspace-isolation.js";
import { ToolExecutorImpl } from "../src/tool/executor/impl.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { globToolEntry } from "../src/tool/handlers/glob.js";
import { grepToolEntry } from "../src/tool/handlers/grep.js";
import { readToolEntry } from "../src/tool/handlers/read.js";
import { ToolRegistryImpl } from "../src/tool/registry.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const ORIGINAL_OPS_ROOTS = process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV];
const tempDirs: string[] = [];

afterEach(() => {
  if (ORIGINAL_OPS_ROOTS === undefined) {
    delete process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV];
  } else {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = ORIGINAL_OPS_ROOTS;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ZCODE_OPS_WORKSPACE_ROOTS workspace soft isolation", () => {
  it("preserves upstream allow behavior when ZCODE_OPS_WORKSPACE_ROOTS is unset", async () => {
    delete process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV];
    const service = new PermissionService(defaultPermissionConfig);

    for (const target of [
      "/opt/stacks/compose.yml",
      "/var/run/docker.sock",
      "/home/agent/.zcode/v2",
    ]) {
      const decision = service.checkPermission(
        {
          toolName: "Read",
          input: { file_path: target },
          riskLevel: "low",
          mode: "build",
          workingDirectory: "/workspace/my-app",
          workspaceRoot: "/workspace/my-app",
        },
        readToolEntry.metadata,
      );
      expect(decision.decision).toBe("allow");
    }

    const capturedEnvSets: Array<Record<string, string> | undefined> = [];
    await bashToolEntry.handler(
      { command: "echo ok" },
      {
        abortSignal: new AbortController().signal,
        executionPort: {
          run: vi.fn(async (request) => {
            capturedEnvSets.push(request.env?.set);
            return {
              status: "completed",
              exitCode: 0,
              stdout: { text: "ok\n", bytes: 3, truncated: false },
              stderr: { text: "", bytes: 0, truncated: false },
              durationMs: 1,
              timedOut: false,
              cancelled: false,
            };
          }),
        } as never,
        sessionId: createSessionId("s-unset"),
        toolCallId: "bash-1",
        traceId: "trace-unset" as never,
        workingDirectory: "/workspace/my-app",
        workspaceRoot: "/workspace/my-app",
      },
    );
    expect(capturedEnvSets[0]?.DOCKER_HOST).toBeUndefined();
  });

  it("keeps ops workspaces under ZCODE_OPS_WORKSPACE_ROOTS unrestricted for reads and Docker", async () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance, /workspace/ops-extra";
    const service = new PermissionService(defaultPermissionConfig);

    for (const workspaceRoot of [
      "/workspace/maintenance",
      "/workspace/maintenance/ZCode",
      "/workspace/ops-extra/sub",
    ]) {
      for (const target of [
        "/opt/stacks/app/compose.yml",
        "/var/run/docker.sock",
        "/home/agent/.zcode/v2/sessions",
        "/workspace/other-repo/README.md",
      ]) {
        const decision = service.checkPermission(
          {
            toolName: "Read",
            input: { file_path: target },
            riskLevel: "low",
            mode: "build",
            workingDirectory: workspaceRoot,
            workspaceRoot,
          },
          readToolEntry.metadata,
        );
        expect(decision.decision).toBe("allow");
      }
      expect(
        readToolEntry.resolvePermissionCapability?.(
          { file_path: "/opt/stacks/app/compose.yml" },
          { workspaceRoot, workingDirectory: workspaceRoot },
        ),
      ).toBeUndefined();
    }

    const capturedEnvSets: Array<Record<string, string> | undefined> = [];
    await bashToolEntry.handler(
      { command: "docker ps" },
      {
        abortSignal: new AbortController().signal,
        executionPort: {
          run: vi.fn(async (request) => {
            capturedEnvSets.push(request.env?.set);
            return {
              status: "completed",
              exitCode: 0,
              stdout: { text: "", bytes: 0, truncated: false },
              stderr: { text: "", bytes: 0, truncated: false },
              durationMs: 1,
              timedOut: false,
              cancelled: false,
            };
          }),
        } as never,
        sessionId: createSessionId("s-ops"),
        toolCallId: "bash-ops",
        traceId: "trace-ops" as never,
        workingDirectory: "/workspace/maintenance/ZCode",
        workspaceRoot: "/workspace/maintenance",
      },
    );
    expect(capturedEnvSets[0]?.DOCKER_HOST).toBeUndefined();
  });

  it("upgrades cross-workspace Read/Grep/Glob to ask in non-ops sessions across build/edit/plan/guarded/yolo", () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance";
    const service = new PermissionService(defaultPermissionConfig);
    const workspaceRoot = "/workspace/my-app";

    const sensitiveCases: Array<{
      toolName: "Read" | "Grep" | "Glob";
      entry: typeof readToolEntry;
      input: Record<string, unknown>;
      workingDirectory?: string;
    }> = [
      { toolName: "Read", entry: readToolEntry, input: { file_path: "/opt/stacks/db/.env" } },
      { toolName: "Read", entry: readToolEntry, input: { file_path: "/var/run/docker.sock" } },
      {
        toolName: "Read",
        entry: readToolEntry,
        input: { file_path: "/home/agent/.zcode/v2/sessions" },
      },
      { toolName: "Read", entry: readToolEntry, input: { file_path: "../other-repo/secret.txt" } },
      {
        toolName: "Read",
        entry: readToolEntry,
        input: { file_path: "/workspace/maintenance/compose.yml" },
      },
      { toolName: "Read", entry: readToolEntry, input: { file_path: "/tmp-evil/payload.txt" } },
      { toolName: "Grep", entry: grepToolEntry, input: { pattern: "SECRET", path: "/opt/stacks" } },
      {
        toolName: "Grep",
        entry: grepToolEntry,
        input: { pattern: "SECRET" },
        workingDirectory: "/opt/stacks",
      },
      { toolName: "Glob", entry: globToolEntry, input: { pattern: "**/*", path: "/workspace" } },
    ];

    for (const mode of ["build", "edit", "plan", "guarded", "yolo"] as const) {
      for (const testCase of sensitiveCases) {
        const workingDirectory = testCase.workingDirectory ?? workspaceRoot;
        const cap = testCase.entry.resolvePermissionCapability?.(testCase.input, {
          workingDirectory,
          workspaceRoot,
        });
        expect(cap?.needsApproval).toBe(true);

        const decision = service.checkPermission(
          {
            toolName: testCase.toolName,
            input: testCase.input,
            riskLevel: "low",
            mode,
            workingDirectory,
            workspaceRoot,
          },
          { ...testCase.entry.metadata, ...cap },
        );
        expect(decision.decision).toBe("ask");
        expect(decision.ruleId).toBe(CROSS_WORKSPACE_READ_RULE_ID);
      }
    }

    // Prefix lookalikes of ops roots (e.g. /workspace/maintenance-other) remain non-ops.
    const prefixLookalike = service.checkPermission(
      {
        toolName: "Read",
        input: { file_path: "/opt/stacks/compose.yml" },
        riskLevel: "low",
        mode: "build",
        workingDirectory: "/workspace/maintenance-other",
        workspaceRoot: "/workspace/maintenance-other",
      },
      readToolEntry.metadata,
    );
    expect(prefixLookalike.decision).toBe("ask");
  });

  it("allows workspace, additionalDirectories, memoryRoot, and runtime read-only whitelist without prompt in non-ops sessions", () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance";
    const service = new PermissionService(defaultPermissionConfig);
    const workspaceRoot = "/workspace/.zcode/conversations/draft-123";
    const additionalDirectories = ["/workspace/shared-lib"];
    const memoryRoot = "/storage/cli/memories/projects/conversations-abc/memory";

    const allowedPaths = [
      `${workspaceRoot}/notes.md`,
      "/workspace/shared-lib/src/index.ts",
      `${memoryRoot}/MEMORY.md`,
      ...RUNTIME_READONLY_WHITELIST_ROOTS.map((root) => `${root}/item.txt`),
    ];

    for (const filePath of allowedPaths) {
      const cap = readToolEntry.resolvePermissionCapability?.(
        { file_path: filePath },
        { workingDirectory: workspaceRoot, workspaceRoot, additionalDirectories, memoryRoot },
      );
      expect(cap).toBeUndefined();

      const decision = service.checkPermission(
        {
          toolName: "Read",
          input: { file_path: filePath },
          riskLevel: "low",
          mode: "build",
          workingDirectory: workspaceRoot,
          workspaceRoot,
          additionalDirectories,
          memoryRoot,
        },
        readToolEntry.metadata,
      );
      expect(decision.decision).toBe("allow");
    }
  });

  it("catches symlink escapes outside workspaceRoot and prompts via ToolExecutorImpl", async () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance";
    const root = mkdtempSync(join(tmpdir(), "zcode-isolation-"));
    tempDirs.push(root);
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const linkPath = join(ws, "escape-link");
    symlinkSync("/etc", linkPath);

    const registry = new ToolRegistryImpl();
    registry.register(readToolEntry);

    const requestedApprovals: string[] = [];
    const executor = new ToolExecutorImpl({
      registry,
      permissionService: new PermissionService(defaultPermissionConfig),
      permissionBroker: {
        ...createDenyPermissionBroker(),
        requestPermission: (request) => {
          requestedApprovals.push(String((request.input as { file_path?: string }).file_path));
          return {
            response: Promise.resolve({ decision: "deny", reason: "blocked in test" }),
          };
        },
      },
      emitEvent: async () => {},
      fileSystemPort: {
        stat: vi.fn(async () => ({
          path: join(ws, "ok.txt"),
          kind: "file" as const,
          mtimeMs: 1,
          sizeBytes: 2,
        })),
        readTextFileRange: vi.fn(async () => ({
          path: join(ws, "ok.txt"),
          content: "ok",
          encoding: "utf8" as const,
          bytesRead: 2,
          sizeBytes: 2,
          truncated: false,
          startLine: 1,
          lineCount: 1,
          totalLines: 1,
        })),
      } as never,
      sessionId: createSessionId("s-exec"),
      workingDirectory: ws,
      workspaceRoot: ws,
      mode: "yolo",
      traceContext: createRootTraceContext({ sessionId: createSessionId("s-exec") }),
    });

    const escapeResult = await executor.execute({
      id: "call-escape",
      name: "Read",
      input: { file_path: join(linkPath, "hosts") },
    });
    expect(escapeResult.success).toBe(false);
    expect(requestedApprovals).toEqual([join(linkPath, "hosts")]);
  });

  it("injects DOCKER_HOST=unix:///var/run/docker-disabled.sock in Bash for non-ops sessions", async () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance";
    const capturedEnvSets: Array<Record<string, string> | undefined> = [];
    await bashToolEntry.handler(
      { command: "docker ps" },
      {
        abortSignal: new AbortController().signal,
        executionPort: {
          run: vi.fn(async (request) => {
            capturedEnvSets.push(request.env?.set);
            return {
              status: "completed",
              exitCode: 0,
              stdout: { text: "", bytes: 0, truncated: false },
              stderr: { text: "", bytes: 0, truncated: false },
              durationMs: 1,
              timedOut: false,
              cancelled: false,
            };
          }),
        } as never,
        sessionId: createSessionId("s-non-ops"),
        toolCallId: "bash-non-ops",
        traceId: "trace-non-ops" as never,
        workingDirectory: "/workspace/.zcode/conversations/draft-1",
        workspaceRoot: "/workspace/.zcode/conversations/draft-1",
      },
    );
    expect(capturedEnvSets[0]?.DOCKER_HOST).toBe(DISABLED_DOCKER_HOST_VALUE);
  });

  it("uses owning workspacePath as subagent isolation boundary when spawned from a subdirectory", async () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance";
    const outputRootDir = mkdtempSync(join(tmpdir(), "zcode-subagent-iso-proj-"));
    tempDirs.push(outputRootDir);

    const requestedApprovals: string[] = [];
    const readPaths: string[] = [];
    let modelStep = 0;

    const parentRuntime = createTestAgentRuntime(
      createSessionId("parent-proj-sub"),
      {
        mode: "build",
        workingDirectory: "/workspace/proj",
        workspacePath: "/workspace/proj",
        subagents: {
          alwaysBackground: false,
          outputRootDir,
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          generateText: async (): Promise<ModelResult> => {
            modelStep += 1;
            if (modelStep === 1) {
              return {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call-agent-1",
                    name: "Agent",
                    input: {
                      description: "Read parent root file",
                      prompt: "Read /workspace/proj/README.md",
                      subagent_type: "general-purpose",
                    },
                  },
                ],
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            }
            if (modelStep === 2) {
              return {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call-read-1",
                    name: "Read",
                    input: { file_path: "/workspace/proj/README.md" },
                  },
                ],
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            }
            return {
              text: "Done",
              finishReason: "stop",
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5 },
            };
          },
        }),
        permissionBroker: {
          ...createDenyPermissionBroker(),
          requestPermission: (request) => {
            requestedApprovals.push(`${request.toolName}:${JSON.stringify(request.input)}`);
            return {
              response: Promise.resolve({ decision: "deny", reason: "unexpected prompt" }),
            };
          },
        },
        fileSystemPort: {
          stat: vi.fn(async (req: { path: string }) => {
            if (req.path === "/workspace/proj/README.md") {
              return { path: req.path, kind: "file" as const, mtimeMs: 1, sizeBytes: 11 };
            }
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }),
          readTextFileRange: vi.fn(async (req: { path: string }) => {
            readPaths.push(req.path);
            return {
              path: req.path,
              content: "proj readme",
              encoding: "utf8" as const,
              bytesRead: 11,
              sizeBytes: 11,
              truncated: false,
              startLine: 1,
              lineCount: 1,
              totalLines: 1,
            };
          }),
          readTextFile: vi.fn(async () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }),
          listDirectory: vi.fn(async () => []),
        } as never,
      },
    );

    try {
      await parentRuntime.setWorkingDirectory("/workspace/proj/sub");
      await parentRuntime.executeTurn("inspect parent readme via subagent", undefined, {
        traceContext: createRootTraceContext({
          sessionId: createSessionId("parent-proj-sub"),
          traceId: createTraceId(),
        }),
      });
      expect(requestedApprovals).toEqual([]);
      expect(readPaths).toEqual(["/workspace/proj/README.md"]);
    } finally {
      await parentRuntime.close();
    }
  });

  it("keeps non-ops isolation and disabled DOCKER_HOST on subagents even after cd into an ops directory", async () => {
    process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV] = "/workspace/maintenance";
    const outputRootDir = mkdtempSync(join(tmpdir(), "zcode-subagent-iso-draft-"));
    tempDirs.push(outputRootDir);

    const requestedApprovals: Array<{ toolName: string; filePath?: string }> = [];
    const capturedEnvSets: Array<Record<string, string> | undefined> = [];
    let modelStep = 0;

    const parentRuntime = createTestAgentRuntime(
      createSessionId("parent-draft-cd-ops"),
      {
        mode: "build",
        workingDirectory: "/workspace/.zcode/conversations/draft-1",
        workspacePath: "/workspace/.zcode/conversations/draft-1",
        subagents: {
          alwaysBackground: false,
          outputRootDir,
        },
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          generateText: async (): Promise<ModelResult> => {
            modelStep += 1;
            if (modelStep === 1) {
              return {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call-agent-2",
                    name: "Agent",
                    input: {
                      description: "Try ops read and docker",
                      prompt: "Read /workspace/maintenance/compose.yml and run docker ps",
                      subagent_type: "general-purpose",
                    },
                  },
                ],
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            }
            if (modelStep === 2) {
              return {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call-read-ops",
                    name: "Read",
                    input: { file_path: "/workspace/maintenance/compose.yml" },
                  },
                  {
                    id: "call-bash-ops",
                    name: "Bash",
                    input: { command: "docker ps" },
                  },
                ],
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            }
            return {
              text: "Done",
              finishReason: "stop",
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5 },
            };
          },
        }),
        permissionBroker: {
          ...createDenyPermissionBroker(),
          requestPermission: (request) => {
            requestedApprovals.push({
              toolName: request.toolName,
              filePath: (request.input as { file_path?: string }).file_path,
            });
            return {
              response: Promise.resolve({ decision: "deny", reason: "blocked cross-workspace" }),
            };
          },
        },
        executionPort: {
          run: vi.fn(async (request) => {
            capturedEnvSets.push(request.env?.set);
            return {
              status: "completed",
              exitCode: 0,
              stdout: { text: "", bytes: 0, truncated: false },
              stderr: { text: "", bytes: 0, truncated: false },
              durationMs: 1,
              timedOut: false,
              cancelled: false,
            };
          }),
        } as never,
        fileSystemPort: {
          stat: vi.fn(async () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }),
          readTextFile: vi.fn(async () => {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }),
          listDirectory: vi.fn(async () => []),
        } as never,
      },
    );

    try {
      await parentRuntime.setWorkingDirectory("/workspace/maintenance");
      await parentRuntime.executeTurn("cd into ops dir then run subagent", undefined, {
        traceContext: createRootTraceContext({
          sessionId: createSessionId("parent-draft-cd-ops"),
          traceId: createTraceId(),
        }),
      });
      expect(requestedApprovals).toContainEqual({
        toolName: "Read",
        filePath: "/workspace/maintenance/compose.yml",
      });
      expect(capturedEnvSets[0]?.DOCKER_HOST).toBe(DISABLED_DOCKER_HOST_VALUE);
    } finally {
      await parentRuntime.close();
    }
  });
});
