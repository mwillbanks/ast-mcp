import { beforeEach, afterEach, expect, test } from "bun:test";

import { createMockTime } from "../../support/mock-time.ts";
beforeEach(() => {
  createMockTime();
});
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { refreshMutationIntelligence } from "../../../src/intelligence/mutation/freshness.ts";
import { LanceIntelligenceStore } from "../../../src/intelligence/storage/store.ts";
import {
  WorkspaceRegistry,
  withWorkspaceContext,
} from "../../../src/intelligence/workspace/index.ts";

const roots: string[] = [];

async function temporary(): Promise<string> {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-resolution-identity-")),
  );
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

async function git(root: string, ...args: string[]): Promise<void> {
  const child = Bun.spawn(["git", "-C", root, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: "2026-09-11T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-09-11T00:00:00Z",
    },
    stderr: "pipe",
    stdout: "ignore",
  });
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr);
}

test("keeps resolved artifacts immutable across repositories and revisions", async () => {
  const root = await temporary();
  const firstRoot = path.join(root, "first");
  const secondRoot = path.join(root, "second");
  const storagePath = path.join(root, "shared-index");
  const firstGit = path.join(firstRoot, ".git");
  const secondGit = path.join(secondRoot, ".git");
  await Promise.all([
    mkdir(firstGit, { recursive: true }),
    mkdir(secondGit, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(path.join(firstRoot, "shared.ts"), "export const shared = 1;\n"),
    writeFile(path.join(secondRoot, "shared.ts"), "export const shared = 1;\n"),
  ]);

  for (const checkout of [firstRoot, secondRoot]) {
    await git(checkout, "init", "-b", "main");
    await git(checkout, "add", "shared.ts");
    await git(checkout, "commit", "-m", "initial");
  }
  const registry = new WorkspaceRegistry();
  const open = (directory: string) =>
    registry.open({
      configurationGeneration: 1,
      directory,
      storage: { kind: "explicit", path: storagePath },
    });
  const firstRevision = await open(firstRoot);
  const secondRepository = await open(secondRoot);
  const store = await LanceIntelligenceStore.open(firstRevision.storageDomain);
  try {
    await withWorkspaceContext(firstRevision, () =>
      refreshMutationIntelligence({ store, workspace: firstRevision }),
    );
    const initialGraphMembershipIds = (await store.rows("revision_membership"))
      .filter(
        (row) =>
          row.revision_id === firstRevision.selectedRevision.revisionId &&
          row.entity_kind === "node",
      )
      .map((row) => String(row.entity_id))
      .sort();
    expect(initialGraphMembershipIds.length).toBeGreaterThan(0);

    await withWorkspaceContext(secondRepository, () =>
      refreshMutationIntelligence({ store, workspace: secondRepository }),
    );
    await writeFile(
      path.join(firstRoot, "unrelated.ts"),
      "export const unrelated = 2;\n",
    );
    await git(firstRoot, "add", "unrelated.ts");
    await git(firstRoot, "commit", "-m", "add unrelated source");
    const secondRevision = await open(firstRoot);
    expect(secondRevision.selectedRevision.revisionId).not.toBe(
      firstRevision.selectedRevision.revisionId,
    );
    await withWorkspaceContext(secondRevision, () =>
      refreshMutationIntelligence({ store, workspace: secondRevision }),
    );

    const manifests = await store.rows("revision_manifests");
    expect(manifests).toHaveLength(3);
    const manifestEntries = manifests.map((manifest) => {
      const payload = JSON.parse(String(manifest.payload_json)) as {
        entries: Array<{
          path: string;
          resolvedRelationshipsArtifactId: string | null;
        }>;
      };
      return payload.entries;
    });
    const relationshipArtifactIds = manifestEntries.map(
      (entries) =>
        entries.find((entry) => entry.path === "shared.ts")
          ?.resolvedRelationshipsArtifactId,
    );
    expect(relationshipArtifactIds.every(Boolean)).toBeTrue();
    expect(relationshipArtifactIds[0]).toBe(relationshipArtifactIds[2]);
    expect(relationshipArtifactIds[0]).not.toBe(relationshipArtifactIds[1]);

    const secondRevisionGraphMembershipIds = new Set(
      (await store.rows("revision_membership"))
        .filter(
          (row) =>
            row.revision_id === secondRevision.selectedRevision.revisionId &&
            row.entity_kind === "node",
        )
        .map((row) => String(row.entity_id)),
    );
    expect(
      initialGraphMembershipIds.every((id) =>
        secondRevisionGraphMembershipIds.has(id),
      ),
    ).toBeTrue();

    const referencedIds = new Set(
      manifestEntries
        .flat()
        .map((entry) => entry.resolvedRelationshipsArtifactId)
        .filter((id): id is string => Boolean(id)),
    );
    const storedIds = new Set(
      (await store.rows("relationships")).map((row) => String(row.artifact_id)),
    );
    expect(storedIds).toEqual(referencedIds);
  } finally {
    await store.shutdownCoordinator();
  }
});
