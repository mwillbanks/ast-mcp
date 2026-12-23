import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  attributionCommand,
  attributionDigest,
  attributionTrailer,
  authenticateAttribution,
  captureAttribution,
} from "../../scripts/release/attribution.ts";
import { releaseBranchRef } from "../../scripts/release/identity.ts";
import {
  releaseNotesCommand,
  renderReleaseNotes,
  usesHostedBenchmarks,
} from "../../scripts/release/render-release-notes.ts";

const version = "0.9.2";
const header = "---\ntitle: AST-MCP 0.9.2\n---\n";
const site = "https://mwillbanks.github.io/ast-mcp";

test("host benchmarks after the last embedded report", () => {
  expect(usesHostedBenchmarks("0.9.1")).toBeFalse();
  for (const release of [version, "0.10.0", "1.0.0"])
    expect(usesHostedBenchmarks(release)).toBeTrue();
});

test("render hosted links outside literal Markdown examples", async () => {
  const example = "~~~md\n<Example />\n[link](/docs/example)\n~~~~";
  const body = "[guide](/docs/guide)\n[ref]: /docs?q=a\n" + example;
  const output = await releaseNotesCommand([version], (path) => {
    expect(path).toBe("website/content/docs/releases/0.9.2.mdx");
    const source = new Blob([(header + body).replaceAll("\n", "\r\n")]);
    return { exists: async () => true, slice: source.slice.bind(source) };
  });
  expect(output).toBe(
    `[guide](${site}/docs/guide)\n[ref]: ${site}/docs?q=a\n${example}\n\n[Read the full release notes on the documentation site](${site}/docs/releases/0.9.2/).\n`,
  );
});

test.each([
  ["plain", "Missing MDX"],
  ["---\ntitle: [\n---\n", "Invalid YAML"],
  ["---\n- item\n---\n", "must be a mapping"],
  ["---\ntitle: 1.0.0\n---\n", "title must match"],
  [header + "NEXT_RELEASE", "require versioned"],
  [header + "export const x = 1", "portable Markdown"],
  [header + "~~~md", "Invalid release notes body"],
  [header, "Invalid release notes body"],
])("reject invalid release source %s", (source, error) => {
  expect(() => renderReleaseNotes(source, version)).toThrow(error);
});

test("reject missing, oversized and invalid UTF-8 sources before rendering", async () => {
  await expect(releaseNotesCommand([version, "a", "b"])).rejects.toThrow(
    "Usage:",
  );
  for (const [bytes, error] of [
    [undefined, "missing"],
    [new Uint8Array(1024 * 1024 + 1), "too large"],
    [Uint8Array.of(255), "utf-8"],
  ] as const) {
    await expect(
      releaseNotesCommand([version, "notes"], () => ({
        exists: async () => !!bytes,
        slice: (start, end) => new Blob(bytes ? [bytes] : []).slice(start, end),
      })),
    ).rejects.toThrow(error);
  }
});

const base = "a".repeat(40);
const repository = "owner/repo";
test("reject malformed attribution before accessing the workflow", async () => {
  expect(() => attributionDigest("a".repeat(65537))).toThrow("oversized");
  expect(() => attributionTrailer("0", "abc")).toThrow(
    "Invalid attribution run",
  );
  await expect(
    authenticateAttribution(async () => [], repository, base, "release"),
  ).rejects.toThrow("Missing attribution receipt");
  await expect(
    captureAttribution(
      ".",
      async () => [{ ref: releaseBranchRef, object: { sha: "bad" } }],
      repository,
      base,
    ),
  ).rejects.toThrow("Invalid version branch");
});

test("append the verified attribution receipt to existing job outputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "attribution-output-"));
  try {
    const output = join(root, "output");
    await writeFile(output, "existing=true\n");
    const snapshot = "W10";
    const digest = attributionDigest(snapshot);
    const head = "b".repeat(40);
    const repo = { full_name: repository };
    await attributionCommand(
      root,
      async (path) => {
        if (path.startsWith("git/matching-refs/"))
          return [{ ref: releaseBranchRef, object: { sha: head } }];
        if (path === "git/commits/" + head)
          return {
            parents: [{ sha: base }],
            message: attributionTrailer("42", snapshot),
          };
        if (path === "actions/runs/42")
          return {
            id: 42,
            path: ".github/workflows/ci.yml",
            head_branch: "main",
            head_sha: base,
            event: "push",
            repository: repo,
            head_repository: repo,
          };
        if (path.startsWith("actions/runs/42/jobs?"))
          return {
            jobs: [
              {
                name: "Attribution " + digest,
                head_sha: base,
                conclusion: "success",
              },
            ],
          };
        throw new Error(path);
      },
      {
        GITHUB_REPOSITORY: repository,
        GITHUB_SHA: base,
        GITHUB_OUTPUT: output,
      },
    );
    expect(await readFile(output, "utf8")).toBe(
      "existing=true\ndigest=" + digest + "\nsnapshot=W10\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
