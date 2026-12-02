import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

interface ProjectMemoryRootInput {
  cliStorageRoot: string;
  workspaceIdentity?: string;
  workspacePath: string;
}

export function resolveProjectMemoryRoot(input: ProjectMemoryRootInput): string {
  const workspaceIdentity = input.workspaceIdentity?.trim();
  const normalizedWorkspacePath = resolve(input.workspacePath);
  const draftSharedParent = !workspaceIdentity
    ? resolveDraftSharedParent(normalizedWorkspacePath)
    : undefined;
  const rawKeySource = workspaceIdentity || draftSharedParent || normalizedWorkspacePath;
  const keySource =
    !workspaceIdentity && process.platform === "win32"
      ? rawKeySource.toLowerCase()
      : rawKeySource;
  const hash = createHash("sha256").update(keySource).digest("hex").slice(0, 16);
  const slug = workspaceIdentity
    ? "project"
    : draftSharedParent
      ? "conversations"
      : sanitizeProjectSlug(basename(normalizedWorkspacePath) || "project");

  return join(input.cliStorageRoot, "memories", "projects", `${slug}-${hash}`, "memory");
}

function resolveDraftSharedParent(normalizedWorkspacePath: string): string | undefined {
  const dirName = basename(normalizedWorkspacePath);
  if (!dirName.startsWith("draft-") || dirName.length <= "draft-".length) {
    return undefined;
  }
  const parentDir = dirname(normalizedWorkspacePath);
  const parentPosix = parentDir.replace(/\\/g, "/");
  if (
    parentPosix.endsWith("/.zcode/conversations") ||
    parentPosix.endsWith("/.zcode/workspace")
  ) {
    return parentDir;
  }
  return undefined;
}

function sanitizeProjectSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "project";
}
