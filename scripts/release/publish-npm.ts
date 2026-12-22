import { parseReleaseContext } from "./context.ts";
import { publishNpmRelease } from "./npm-publication.ts";

const context = parseReleaseContext(process.env.RELEASE_CONTEXT ?? "");
const history = new Set(
  (await Bun.$`git rev-list --first-parent HEAD`.quiet().text())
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
);
