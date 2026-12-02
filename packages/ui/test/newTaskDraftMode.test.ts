import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveInitialDraftMode } from "../src/v4/composer/newTaskDraft.js";
import type { ComposerScope } from "../src/v4/composer/composerDraftStore.js";

const noProject = { projectId: null } as unknown as ComposerScope;
const withProject = { projectId: "project-1" } as unknown as ComposerScope;

describe("resolveInitialDraftMode", () => {
  it("never inherits yolo for a project-less draft", () => {
    assert.equal(resolveInitialDraftMode("yolo", noProject), "build");
  });

  it("keeps yolo for a draft that belongs to a project", () => {
    assert.equal(resolveInitialDraftMode("yolo", withProject), "yolo");
    assert.equal(resolveInitialDraftMode("yolo", undefined), "yolo");
  });

  it("falls back to build for plan or missing recent mode", () => {
    assert.equal(resolveInitialDraftMode("plan", withProject), "build");
    assert.equal(resolveInitialDraftMode(undefined, noProject), "build");
  });
});
