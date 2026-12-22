import { appendFile } from "node:fs/promises";

import { api } from "./canary-controller.ts";
import { publicationMode } from "./canary-state.ts";
import { parseReleaseContext } from "./context.ts";
import { evidenceDigest, type Evidence } from "./evidence.ts";
import { npmEnvironment, publishNpmRelease } from "./npm-publication.ts";
import { verifyReleaseBenchmarks } from "./release-benchmarks.ts";

const context = parseReleaseContext(process.env.RELEASE_CONTEXT ?? "");
if (
  context.sourceSha !== process.env.SOURCE_SHA ||
  context.channel !== process.env.RELEASE_CHANNEL ||
  (
    await Bun.$`git rev-parse ${context.sourceSha + "^{tree}"}`.quiet().text()
  ).trim() !== context.sourceTree
)
  throw new Error("Publication context does not match trusted inputs");
const history = new Set(
  (await Bun.$`git rev-list --first-parent ${context.sourceSha}`.quiet().text())
    .trim()
    .split("\n"),
);
const report = await Bun.file(
  "benchmark-evidence/release-benchmarks.json",
).text();
verifyReleaseBenchmarks(JSON.parse(report), {
  tag: "ast-mcp-v" + context.version,
  sha: context.sourceSha,
});
const packages = await publishNpmRelease(
  Bun.argv.slice(2),
  {
    fetch: (url) =>
      fetch(url, {
        headers: { "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(15_000),
      }),
    publish: (command) =>
      Bun.spawn(command, {
        env: npmEnvironment(context, process.env),
        stdout: "inherit",
        stderr: "inherit",
      }).exited,
    delay: Bun.sleep,
  },
  context,
  history,
  await publicationMode(
    context.sourceSha,
    process.env.CANARY_MODE ?? "",
    history,
    api,
  ),
);

const receipt: Evidence = {
  schema: "ast-mcp.release-evidence.v1",
  repository: process.env.GITHUB_REPOSITORY!,
  runId: process.env.GITHUB_RUN_ID!,
  workflowSha: process.env.GITHUB_SHA!,
  context,
  packages,
  benchmarkSha256: new Bun.CryptoHasher("sha256").update(report).digest("hex"),
};
await appendFile(
  process.env.GITHUB_OUTPUT!,
  "receipt=" +
    JSON.stringify(receipt) +
    "\ndigest=" +
    evidenceDigest(receipt) +
    "\n",
);
