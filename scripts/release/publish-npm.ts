import { api } from "./canary-controller.ts";
import { publicationMode } from "./canary-state.ts";
import { parseReleaseContext } from "./context.ts";
import { publishNpmRelease } from "./npm-publication.ts";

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
await publishNpmRelease(
  Bun.argv.slice(2),
  {
    fetch: (url) =>
      fetch(url, {
        headers: { "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(15_000),
      }),
    publish: (command) =>
      Bun.spawn(command, { stdout: "inherit", stderr: "inherit" }).exited,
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
