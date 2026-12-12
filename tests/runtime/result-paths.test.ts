import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { globalConfigPath, withConfig } from "../../src/config";
import {
  withWorkspaceContext,
  type WorkspaceHandle,
} from "../../src/intelligence/workspace/context.ts";
import { patchFiles, writeFilesSafely } from "../../src/patch/engine";
import { deleteFilesSafely } from "../../src/runtime/file-delete";
import {
  hashFilesSafely,
  inspectWorkspaceFileCapabilitiesSafely,
  readFileSafely,
} from "../../src/runtime/file-read";
import { renameFilesSafely } from "../../src/runtime/file-rename";
import { sha256 } from "../../src/runtime/hash";
import { hermeticConfig } from "../support/hermetic-config";

function fakeWorkspace(root: string): WorkspaceHandle {
  return {
    checkoutRoot: root,
    dirtyOverlayId: null,
    repositoryId: "repository",
    selectedRevision: {
      readOnly: false,
      resolvedCommitOid: "a".repeat(40),
      revisionId: "revision",
      selector: { kind: "working" },
    },
    storageDomain: { domainId: "domain" },
    workspaceId: "workspace",
    writeEligibility: { eligible: true },
  } as unknown as WorkspaceHandle;
}

test("write/read results use display paths inside the workspace and absolute paths outside", async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-result-paths-")),
  );
  const outside = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-result-outside-")),
  );
  try {
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      [
        "version = 2",
        "[formatting]",
        "enabled = false",
        'fallback = "preserve"',
        "[[paths]]",
        'id = "workspace"',
        'path = "."',
        'policies = { read = "allow", write = "allow", delete = "allow" }',
        "",
      ].join("\n"),
    );
    const options = hermeticConfig(root);
    const globalFile = globalConfigPath(options);
    await mkdir(path.dirname(globalFile), { recursive: true });
    await writeFile(
      globalFile,
      [
        "version = 2",
        "[[paths]]",
        'id = "external"',
        `path = ${JSON.stringify(outside)}`,
        'policies = { read = "allow", write = "allow", delete = "allow" }',
        "",
      ].join("\n"),
    );
    const outsideFile = path.join(outside, "outside.txt");
    await writeFile(outsideFile, "outside\n");
    const absoluteNotes = path.join(root, "notes.txt");

    await withConfig(options, () =>
      withWorkspaceContext(fakeWorkspace(root), async () => {
        const written = await writeFilesSafely({
          [absoluteNotes]: { content: "alpha\n" },
        });
        const writtenFiles = written.files as Record<
          string,
          Record<string, unknown>
        >;
        expect(Object.keys(writtenFiles)).toEqual(["notes.txt"]);
        expect(writtenFiles["notes.txt"]).toMatchObject({
          created: true,
          filePath: "notes.txt",
          sha256: sha256("alpha\n"),
        });

        const roundTrip = await readFileSafely({
          filePath: "notes.txt",
          mode: "text",
        });
        expect(roundTrip.filePath).toBe("notes.txt");
        expect(roundTrip.content).toBe("alpha\n");

        expect((await hashFilesSafely(["notes.txt"]))[0]).toMatchObject({
          status: "fulfilled",
          value: { filePath: "notes.txt", sha256: sha256("alpha\n") },
        });
        expect(
          (await inspectWorkspaceFileCapabilitiesSafely(["notes.txt"]))[0],
        ).toMatchObject({
          status: "fulfilled",
          value: { filePath: "notes.txt" },
        });
        const withCapabilities = await readFileSafely({
          filePath: "notes.txt",
          includeCapabilities: true,
          mode: "text",
        });
        expect(withCapabilities.filePath).toBe("notes.txt");
        expect(withCapabilities.capabilities?.filePath).toBe("notes.txt");

        const patched = await patchFiles({
          "notes.txt": {
            aiderBlocks: [{ replace: "beta", search: "alpha" }],
            diff: true,
            expectedSha256: sha256("alpha\n"),
            patchStrategy: "aider_block",
          },
        });
        const patchedFiles = patched.files as Record<
          string,
          Record<string, unknown>
        >;
        expect(Object.keys(patchedFiles)).toEqual(["notes.txt"]);
        expect(patchedFiles["notes.txt"]).toMatchObject({
          filePath: "notes.txt",
          sha256: sha256("beta\n"),
        });
        expect(patchedFiles["notes.txt"]?.diff).toContain("--- notes.txt");

        const renamed = await renameFilesSafely({
          "notes.txt": {
            destination: "renamed.txt",
            expectedSha256: sha256("beta\n"),
          },
        });
        expect(Object.keys(renamed.files)).toEqual(["notes.txt"]);
        expect(renamed.files["notes.txt"]).toMatchObject({
          destinationPath: "renamed.txt",
          renamed: true,
        });

        const deleted = await deleteFilesSafely({
          "renamed.txt": { expectedSha256: sha256("beta\n") },
        });
        expect(Object.keys(deleted.files)).toEqual(["renamed.txt"]);

        expect((await hashFilesSafely([outsideFile]))[0]).toMatchObject({
          status: "fulfilled",
          value: { filePath: outsideFile, sha256: sha256("outside\n") },
        });
        const outsideRead = await readFileSafely({
          filePath: outsideFile,
          mode: "text",
        });
        expect(outsideRead.filePath).toBe(outsideFile);
      }),
    );
  } finally {
    await rm(root, { force: true, recursive: true });
    await rm(outside, { force: true, recursive: true });
  }
}, 45_000);
