import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";

export const ZCODE_OPS_WORKSPACE_ROOTS_ENV = "ZCODE_OPS_WORKSPACE_ROOTS";
export const DISABLED_DOCKER_HOST_VALUE = "unix:///var/run/docker-disabled.sock";
export const CROSS_WORKSPACE_READ_RULE_ID = "workspace.isolation.crossWorkspaceRead";

export const RUNTIME_READONLY_WHITELIST_ROOTS = [
  "/home/agent/.zcode/skills",
  "/home/agent/.zcode/agents",
  "/home/agent/.zcode/cli/plugins",
  "/home/agent/.zcode/cli/artifacts",
  "/home/agent/.zcode/cli/image-cache",
  "/home/agent/.zcode/cli/pdf-cache",
  "/home/agent/.zcode/cli/memories",
  "/app/zcode",
  "/tmp",
] as const;

const READ_ISOLATION_TOOLS = new Set(["Read", "Grep", "Glob"]);

export function parseOpsWorkspaceRoots(
  envValue: string | undefined = process.env[ZCODE_OPS_WORKSPACE_ROOTS_ENV],
): string[] {
  if (!envValue || envValue.trim().length === 0) return [];
  return envValue
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => resolve(entry));
}

function isLexicallyWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveWithExistingAncestorRealpath(targetPath: string): string | undefined {
  const normalized = resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = normalized;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    trailingSegments.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    const realAncestor = realpathSync(cursor);
    return trailingSegments.length === 0 ? realAncestor : join(realAncestor, ...trailingSegments);
  } catch {
    return undefined;
  }
}

export function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const normalizedTarget = resolve(targetPath);
  const normalizedRoot = resolve(rootPath);
  if (!isLexicallyWithinRoot(normalizedTarget, normalizedRoot)) {
    return false;
  }

  // Only enforce realpath containment when the root itself exists on disk;
  // this catches symlink escapes in live containers while keeping virtual unit-test paths intact.
  if (existsSync(normalizedRoot)) {
    try {
      const realRoot = realpathSync(normalizedRoot);
      const realTarget = resolveWithExistingAncestorRealpath(normalizedTarget);
      if (realTarget && !isLexicallyWithinRoot(realTarget, realRoot)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function isOpsWorkspaceSession(
  input: {
    workspacePath?: string;
    workspaceRoot?: string;
    workingDirectory?: string;
  },
  envValue?: string,
): boolean {
  const opsRoots = parseOpsWorkspaceRoots(envValue);
  if (opsRoots.length === 0) return true;
  const sessionRoot = input.workspacePath ?? input.workspaceRoot ?? input.workingDirectory;
  if (!sessionRoot) return false;
  return opsRoots.some((root) => isPathWithinRoot(sessionRoot, root));
}

export function shouldDisableHostDockerForSession(
  input: {
    workspacePath?: string;
    workspaceRoot?: string;
    workingDirectory?: string;
  },
  envValue?: string,
): boolean {
  const opsRoots = parseOpsWorkspaceRoots(envValue);
  if (opsRoots.length === 0) return false;
  return !isOpsWorkspaceSession(input, envValue);
}

export function resolveReadToolTargetPath(input: {
  toolName: string;
  toolInput: unknown;
  workingDirectory?: string;
  workspaceRoot?: string;
}): string | undefined {
  if (!READ_ISOLATION_TOOLS.has(input.toolName)) return undefined;
  const baseDir = input.workingDirectory ?? input.workspaceRoot;
  const record =
    input.toolInput && typeof input.toolInput === "object"
      ? (input.toolInput as Record<string, unknown>)
      : undefined;

  if (input.toolName === "Read") {
    const filePath = record?.file_path;
    if (typeof filePath !== "string" || filePath.length === 0) return undefined;
    return isAbsolute(filePath)
      ? normalize(filePath)
      : baseDir
        ? resolve(baseDir, filePath)
        : undefined;
  }

  const searchPath = record?.path;
  if (typeof searchPath === "string" && searchPath.length > 0) {
    return isAbsolute(searchPath)
      ? normalize(searchPath)
      : baseDir
        ? resolve(baseDir, searchPath)
        : undefined;
  }
  return baseDir ? resolve(baseDir) : undefined;
}

export function isCrossWorkspaceSensitiveRead(
  input: {
    toolName: string;
    toolInput: unknown;
    workingDirectory?: string;
    workspacePath?: string;
    workspaceRoot?: string;
    additionalDirectories?: readonly string[];
    memoryRoot?: string;
  },
  envValue?: string,
): boolean {
  const opsRoots = parseOpsWorkspaceRoots(envValue);
  if (opsRoots.length === 0) return false;
  if (
    isOpsWorkspaceSession(
      {
        workspacePath: input.workspacePath,
        workspaceRoot: input.workspaceRoot,
        workingDirectory: input.workingDirectory,
      },
      envValue,
    )
  ) {
    return false;
  }

  const targetPath = resolveReadToolTargetPath(input);
  if (!targetPath) return false;

  const sessionRoot = input.workspacePath ?? input.workspaceRoot ?? input.workingDirectory;
  const allowedRoots: string[] = [
    ...(sessionRoot ? [sessionRoot] : []),
    ...(input.additionalDirectories ?? []),
    ...(input.memoryRoot ? [input.memoryRoot] : []),
    ...RUNTIME_READONLY_WHITELIST_ROOTS,
  ];
  return !allowedRoots.some((root) => isPathWithinRoot(targetPath, root));
}
