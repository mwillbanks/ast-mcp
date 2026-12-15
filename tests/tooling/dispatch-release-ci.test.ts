import { describe, expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  dispatchReleaseCi,
  formatReleaseChangelog,
  runReleaseCi,
} from "../../scripts/release/dispatch-release-ci";
import {
  releaseChangelog,
  releaseDraft,
  releaseManifest,
  releasePage,
  prepareReleaseContent,
} from "../../scripts/release/prepare-release-content.ts";
import {
  releaseNotesCommand,
  renderReleaseNotes,
} from "../../scripts/release/render-release-notes.ts";

const repository = "mwillbanks/ast-mcp";
const version = "0.9.0";
const page = releasePage(version);
const authoredNotes = "---\ntitle: NEXT_RELEASE\n---\n\nRelease notes.\n";
const versionedNotes = authoredNotes.replace("NEXT_RELEASE", version);
const draftChangelog = "# Changelog\n\n## NEXT_RELEASE\n\n- entry\n";
const readme = "README.md";
const draftReadme = "# AST-MCP\n\nAvailable since NEXT_RELEASE.\n";
const versionedReadme = draftReadme.replace("NEXT_RELEASE", version);
const sha = "a".repeat(40);
const normalizedSha = "b".repeat(40);
const formatted = draftChangelog.replace("NEXT_RELEASE", version);
const unformatted = "# Changelog\n\n## 0.9.0\n\n\n* entry\n";
type Api = Parameters<typeof dispatchReleaseCi>[2];
function releasePr(headSha = sha) {
  return {
    state: "open",
    base: { ref: "main" },
    head: {
      ref: "release-please--branches--main",
      sha: headSha,
      repo: { full_name: repository },
    },
    labels: [{ name: "autorelease: pending" }],
  };
}
function harness(pr = releasePr()) {
  const reads: number[] = [];
  const dispatches: [string, string][] = [];
  const api: Api = {
    pullRequest: async (number) => {
      reads.push(number);
      return structuredClone(pr);
    },
    dispatch: async (ref, commit) => {
      dispatches.push([ref, commit]);
    },
  };
  const run = (output = '[{"number":24}]') =>
    dispatchReleaseCi(repository, output, api);
  return { api, reads, dispatches, run, pr };
}
describe("release PR validation and dispatch", () => {
  test("validates and dispatches each PR once", async () => {
    const h = harness();
    expect(await h.run('[{"number":24},{"number":24},{"number":27}]')).toEqual([
      sha,
      sha,
    ]);
    expect(h.reads).toEqual([24, 27]);
    expect(h.dispatches).toEqual([
      ["release-please--branches--main", sha],
      ["release-please--branches--main", sha],
    ]);
  });
  test("handles empty output", async () => {
    const h = harness();
    expect(await h.run("[]")).toEqual([]);
    expect(h.reads).toEqual([]);
  });
  test.each([
    "{",
    "null",
    "{}",
    "1",
    '"release"',
    "[null]",
    "[{}]",
    '[{"number":"24"}]',
    '[{"number":0}]',
    '[{"number":-1}]',
    '[{"number":1.5}]',
    '[{"number":9007199254740992}]',
  ])("rejects malformed output %s", async (output) => {
    const h = harness();
    await expect(h.run(output)).rejects.toThrow();
    expect(h.dispatches).toEqual([]);
  });
  const changes: Array<[string, (pr: ReturnType<typeof releasePr>) => void]> = [
    [
      "closed PR",
      (pr) => {
        pr.state = "closed";
      },
    ],
    [
      "different base",
      (pr) => {
        pr.base.ref = "develop";
      },
    ],
    [
      "fork",
      (pr) => {
        pr.head.repo.full_name = "attacker/ast-mcp";
      },
    ],
    [
      "ordinary branch",
      (pr) => {
        pr.head.ref = "chore/dependencies";
      },
    ],
    [
      "missing pending label",
      (pr) => {
        pr.labels = [];
      },
    ],
    [
      "short SHA",
      (pr) => {
        pr.head.sha = "abc123";
      },
    ],
    [
      "nonhex SHA",
      (pr) => {
        pr.head.sha = "z".repeat(40);
      },
    ],
  ];
  test.each(changes)("rejects %s before dispatching", async (_name, change) => {
    const pr = releasePr();
    change(pr);
    const h = harness(pr);
    await expect(h.run()).rejects.toThrow("unexpected release PR");
    expect(h.dispatches).toEqual([]);
  });
  test.each(["lookup", "dispatch"])(
    "propagates %s failures without dispatching",
    async (operation) => {
      const h = harness(releasePr());
      const failure = async () => {
        throw new Error("operation unavailable");
      };
      if (operation === "lookup") h.api.pullRequest = failure;
      if (operation === "dispatch") h.api.dispatch = failure;
      await expect(h.run()).rejects.toThrow("operation unavailable");
      expect(h.dispatches).toEqual([]);
    },
  );
});

type RequestRecord = {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
};
function apiServer(
  options: { pr?: unknown; status?: number; fail?: string } = {},
) {
  const requests: RequestRecord[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const body: unknown =
        request.method === "POST" ? await request.json() : null;
      requests.push({
        method: request.method,
        path: url.pathname + url.search,
        authorization: request.headers.get("authorization"),
        body,
      });
      if (options.fail && url.pathname.endsWith(options.fail))
        return new Response(null, { status: 503 });
      if (url.pathname.endsWith("/pulls/24"))
        return Response.json(
          options.pr === undefined ? releasePr() : options.pr,
          { status: options.status ?? 200 },
        );
      return new Response(null, { status: 204 });
    },
  });
  const env = {
    GITHUB_TOKEN: "test-token",
    GITHUB_REPOSITORY: repository,
    GITHUB_API_URL: server.url.origin,
    RELEASE_PRS: '[{"number":24}]',
  };
  return { server, requests, env };
}
describe("release dispatch GitHub adapter", () => {
  test("requires valid repository credentials", async () => {
    await expect(runReleaseCi({})).rejects.toThrow("required");
  });
  test.each([
    ["null", null, 200],
    ["array", [], 200],
    ["invalid state", { ...releasePr(), state: 1 }, 200],
    ["invalid labels", { ...releasePr(), labels: null }, 200],
    [
      "deleted head repository",
      { ...releasePr(), head: { ...releasePr().head, repo: null } },
      200,
    ],
    ["HTTP failure", releasePr(), 503],
  ])("validates %s before dispatching", async (_name, pr, status) => {
    const h = apiServer({ pr, status });
    try {
      await expect(runReleaseCi(h.env)).rejects.toThrow();
      expect(h.requests).toHaveLength(1);
    } finally {
      h.server.stop(true);
    }
  });
  test("validates and dispatches the current head", async () => {
    const h = apiServer();
    try {
      expect(await runReleaseCi(h.env)).toEqual([sha]);
      expect(h.requests.map((r) => r.method)).toEqual(["GET", "POST"]);
      expect(h.requests.at(-1)?.authorization).toBe("Bearer test-token");
      expect(h.requests.at(-1)?.body).toEqual({
        ref: "release-please--branches--main",
        inputs: { expected_sha: sha },
      });
    } finally {
      h.server.stop(true);
    }
  });
  test.each(["/pulls/24", "/dispatches"])(
    "propagates API failure at %s",
    async (fail) => {
      const h = apiServer({ fail });
      try {
        await expect(runReleaseCi(h.env)).rejects.toThrow("503");
        if (fail !== "/dispatches")
          expect(h.requests.some((r) => r.path.endsWith("/dispatches"))).toBe(
            false,
          );
      } finally {
        h.server.stop(true);
      }
    },
  );
});
describe("installed changelog formatter", () => {
  test("normalizes the authored changelog and is idempotent", async () => {
    expect(await formatReleaseChangelog(unformatted)).toBe(formatted);
    expect(await formatReleaseChangelog(formatted)).toBe(formatted);
  });
  test("fails closed when the installed formatter rejects input", async () => {
    const spawn = Bun.spawn;
    const failure = spyOn(Bun, "spawn").mockImplementation((() =>
      spawn([process.execPath, "-e", "process.exit(2)"], {
        stdout: "pipe",
        stderr: "pipe",
      })) as typeof Bun.spawn);
    try {
      await expect(formatReleaseChangelog(unformatted)).rejects.toThrow(
        "Bun changelog formatting failed",
      );
    } finally {
      failure.mockRestore();
    }
  });
});
async function runCli(env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(
    [
      process.execPath,
      fileURLToPath(
        new URL(
          "../../scripts/release/dispatch-release-ci.ts",
          import.meta.url,
        ),
      ),
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr };
}
describe("release dispatch CLI", () => {
  test.each([
    {},
    { GITHUB_REPOSITORY: repository },
    {
      GITHUB_TOKEN: "test-token",
      GITHUB_REPOSITORY: "invalid/repository/path",
    },
  ])("rejects invalid credentials %j", async (env) => {
    const result = await runCli(env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("test-token");
  });
  test.each([200, 503])(
    "uses GitHub contracts and handles HTTP %s",
    async (status) => {
      const h = apiServer({ status });
      try {
        const result = await runCli(h.env);
        expect(h.requests[0]).toEqual({
          method: "GET",
          path: `/repos/${repository}/pulls/24`,
          authorization: "Bearer test-token",
          body: null,
        });
        if (status === 200) {
          expect(result.status).toBe(0);
          expect(result.stdout).toContain(
            "Dispatched CI for 1 release PR heads",
          );
          expect(h.requests.at(-1)?.body).toEqual({
            ref: "release-please--branches--main",
            inputs: { expected_sha: sha },
          });
        } else {
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain("503");
          expect(h.requests).toHaveLength(1);
        }
        expect(result.stderr).not.toContain("test-token");
      } finally {
        h.server.stop(true);
      }
    },
  );
});

describe("authored release content", () => {
  const historicalPage = releasePage("0.8.0");
  const historicalNotes = "---\ntitle: 0.8.0\n---\n\nHistorical notes.\n";
  const history = "## 0.8.0\n\n- Historical entry.\n";
  const repoDoc = "docs/ci.md";
  const siteDoc = "website/content/docs/reference/configuration.mdx";
  function files() {
    return new Map([
      [releaseManifest, JSON.stringify({ ".": version })],
      [releaseChangelog, draftChangelog + "\n" + history],
      [releaseDraft, authoredNotes],
      [readme, draftReadme],
      [repoDoc, "Available since NEXT_RELEASE.\n"],
      [siteDoc, "Deprecated since NEXT_RELEASE. Removed since NEXT_RELEASE.\n"],
      [historicalPage, historicalNotes],
    ]);
  }
  const identity = async (value: string) => value;

  test("stamps the README and both docs trees while preserving historical release bytes", async () => {
    const source = files();
    const changes = await prepareReleaseContent(source, identity);
    expect(changes.additions).toEqual(
      new Map([
        [page, versionedNotes],
        [readme, versionedReadme],
        [repoDoc, "Available since 0.9.0.\n"],
        [siteDoc, "Deprecated since 0.9.0. Removed since 0.9.0.\n"],
        [releaseChangelog, formatted + "\n" + history],
      ]),
    );
    expect(changes.deletions).toEqual([releaseDraft]);
    for (const path of changes.deletions) source.delete(path);
    for (const [path, content] of changes.additions) source.set(path, content);
    expect(source.get(historicalPage)).toBe(historicalNotes);
    expect(await prepareReleaseContent(source, identity)).toEqual({
      additions: new Map(),
      deletions: [],
    });
  });

  test("derives the published title from the release manifest", async () => {
    const source = files();
    const nextVersion = "0.9.1";
    const nextPage = releasePage(nextVersion);
    const body = "\n## Release notes\n\nAvailable since NEXT_RELEASE.\n";
    source.set(releaseManifest, JSON.stringify({ ".": nextVersion }));
    source.set(
      releaseDraft,
      "---\ntitle: Next release\ndescription: Shared stdio.\n---\n" + body,
    );

    const changes = await prepareReleaseContent(source, identity);
    expect(changes.additions.get(nextPage)).toBe(
      "---\ntitle: 0.9.1\ndescription: Shared stdio.\n---\n" +
        body.replace("NEXT_RELEASE", nextVersion),
    );
    for (const path of changes.deletions) source.delete(path);
    for (const [path, content] of changes.additions) source.set(path, content);
    expect(await prepareReleaseContent(source, identity)).toEqual({
      additions: new Map(),
      deletions: [],
    });
    source.set(nextPage, historicalNotes);
    await expect(prepareReleaseContent(source, identity)).rejects.toThrow(
      "title must match 0.9.1",
    );
  });

  test("prepares the checked-in draft for release", async () => {
    const root = new URL("../../", import.meta.url);
    const draft = Bun.file(new URL(releaseDraft, root));
    // Release preparation removes the draft from the generated release branch.
    if (!(await draft.exists())) return;
    const source = new Map([
      [releaseManifest, JSON.stringify({ ".": "0.0.0" })],
      [
        releaseChangelog,
        await Bun.file(new URL(releaseChangelog, root)).text(),
      ],
      [releaseDraft, await draft.text()],
    ]);

    const changes = await prepareReleaseContent(source, identity);
    const page = changes.additions.get(releasePage("0.0.0"));
    expect(page).toBeDefined();
    expect(renderReleaseNotes(page!, "0.0.0")).not.toContain("NEXT_RELEASE");
    expect(changes.deletions).toEqual([releaseDraft]);
  });

  test.each([
    [page, versionedNotes, "already exists"],
    [releaseManifest, '{".":"../0.9.0"}', "Invalid AST-MCP release version"],
    [releaseManifest, "null", "Invalid release manifest"],
    [releaseManifest, "{}", "Invalid release manifest"],
    [
      releaseChangelog,
      "# Changelog\n\n- Missing heading.\n",
      "The first changelog section",
    ],
    [releaseChangelog, formatted, "The first changelog section"],
    [
      releaseDraft,
      "Release notes.",
      releaseDraft + ": Missing MDX front matter",
    ],
    [
      releaseDraft,
      "---\ntitle: [\n---\n\nRelease notes.\n",
      releaseDraft + ": Invalid YAML front matter",
    ],
    [
      releaseDraft,
      "---\n- title\n---\n\nRelease notes.\n",
      releaseDraft + ": MDX front matter must be a mapping",
    ],
    [
      historicalPage,
      "Historical NEXT_RELEASE.",
      "Unresolved release placeholder",
    ],
    [
      repoDoc,
      "Incorrectly suffixed NEXT_RELEASE_OLD.",
      "Unresolved release placeholder",
    ],
    [
      releaseChangelog,
      draftChangelog + "\n" + history + "NEXT_RELEASE\n",
      "historical changelog section",
    ],
  ])("rejects invalid release content in %s", async (path, content, error) => {
    const source = files();
    source.set(path, content);
    await expect(prepareReleaseContent(source, identity)).rejects.toThrow(
      error,
    );
  });

  test("rejects formatting that changes an earlier changelog section", async () => {
    await expect(
      prepareReleaseContent(files(), async (value) =>
        value.replace("Historical entry.", "Different entry."),
      ),
    ).rejects.toThrow("historical changelog entries");
  });

  test.each([false, true])(
    "rejects a partially stamped branch, page present: %s",
    async (hasPage) => {
      const source = files();
      source.delete(releaseDraft);
      if (hasPage) source.set(page, versionedNotes);
      else source.set(releaseChangelog, formatted);
      await expect(prepareReleaseContent(source, identity)).rejects.toThrow(
        "Missing authored release draft or changelog",
      );
    },
  );

  test("rejects unresolved placeholders on a previously stamped branch", async () => {
    const source = files();
    source.delete(releaseDraft);
    source.set(page, versionedNotes);
    source.set(releaseChangelog, formatted);
    await expect(prepareReleaseContent(source, identity)).rejects.toThrow(
      "Unresolved release placeholder",
    );
  });
});

describe("GitHub release notes renderer", () => {
  const delimiter = String.fromCharCode(96).repeat(3);
  test("keeps prose, links, tables and ordinary code while linking diagrams to the website", () => {
    const notes =
      '---\ntitle: "AST-MCP 0.9.0"\n---\n\n' +
      "See [configuration](/docs/reference/configuration/#index) or [npm](https://npmjs.com/).\n\n" +
      "| Workload | p95 |\n| --- | ---: |\n| Exact lookup | 43 ms |\n\n" +
      delimiter +
      "mermaid\nflowchart LR\nA --> B\n" +
      delimiter +
      "\n\n" +
      delimiter +
      "text\nimport thing\n[example](/docs/)\n" +
      delimiter +
      "\n";
    const output = renderReleaseNotes(notes, version);
    expect(output).toContain(
      "[configuration](https://mwillbanks.github.io/ast-mcp/docs/reference/configuration/#index)",
    );
    expect(output).toContain("[npm](https://npmjs.com/)");
    expect(output).toContain("| Exact lookup | 43 ms |");
    expect(output).toContain("[example](/docs/)");
    expect(output).not.toContain("flowchart");
    expect(output).not.toContain("title:");
    expect(output).toEndWith(
      "(https://mwillbanks.github.io/ast-mcp/docs/releases/0.9.0/).\n",
    );
    expect(renderReleaseNotes(notes.replaceAll("\n", "\r\n"), version)).toBe(
      output,
    );
  });

  test.each([
    ["missing metadata", "Release notes."],
    ["pending metadata", authoredNotes],
    ["missing prose", "---\ntitle: 0.9.0\n---\n"],
    ["website-only component", versionedNotes + "\n<Chart />"],
    ["unterminated diagram", versionedNotes + "\n~~~mermaid\nA --> B"],
  ])("rejects %s", (_label, notes) => {
    expect(() => renderReleaseNotes(notes, version)).toThrow();
  });
});

describe("release notes CLI boundary", () => {
  const byteLimit = 1024 * 1024;

  test.each([
    [[version], page],
    [[version, "supplied.mdx"], "supplied.mdx"],
  ] as const)(
    "opens the resolved source for %j",
    async (args, expectedPath) => {
      const opens: string[] = [];
      const ranges: [number, number][] = [];
      const result = await releaseNotesCommand(args, (filename) => {
        opens.push(filename);
        return {
          exists: async () => true,
          slice(start, end) {
            ranges.push([start, end]);
            return new Blob([versionedNotes]);
          },
        };
      });
      expect(opens).toEqual([expectedPath]);
      expect(ranges).toEqual([[0, byteLimit + 1]]);
      expect(result).toBe(renderReleaseNotes(versionedNotes, version));
    },
  );

  test.each([
    [[], "Invalid AST-MCP release version"],
    [["../0.9.0"], "Invalid AST-MCP release version"],
    [[version, "supplied.mdx", "extra"], "Usage: render-release-notes"],
  ] as const)(
    "rejects invalid arguments %j before opening a file",
    async (args, message) => {
      await expect(
        releaseNotesCommand(args, () => {
          throw new Error("Unexpected source read");
        }),
      ).rejects.toThrow(message);
    },
  );

  test("does not read a missing file", async () => {
    await expect(
      releaseNotesCommand([version], () => ({
        exists: async () => false,
        slice() {
          throw new Error("Unexpected source read");
        },
      })),
    ).rejects.toThrow("Release notes source is missing");
  });

  test("rejects an oversized source using one bounded read", async () => {
    await expect(
      releaseNotesCommand([version], () => ({
        exists: async () => true,
        slice(start, end) {
          expect([start, end]).toEqual([0, byteLimit + 1]);
          return new Blob([new Uint8Array(end)]);
        },
      })),
    ).rejects.toThrow("Release notes source is too large");
  });

  test("the executable renders the released page to stdout", async () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const child = Bun.spawn(
      [process.execPath, "scripts/release/render-release-notes.ts", "0.8.0"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain(
      "https://mwillbanks.github.io/ast-mcp/docs/releases/0.8.0/",
    );
    expect(stdout).not.toContain("---\ntitle:");
  });
});
