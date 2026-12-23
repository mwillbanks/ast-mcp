import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captureAttribution } from "../../scripts/release/attribution.ts";

// The real Changesets CLI imports the production formatter in a subprocess.
// Intercept only its GitHub transport, never its Markdown or commit resolution.
export function formatterFixture() {
  const formatter = new URL(
    "../../scripts/release/changesets/changelog.ts",
    import.meta.url,
  ).href;
  return `
import formatter from ${JSON.stringify(formatter)};
process.env.GITHUB_TOKEN = "fixture";
globalThis.fetch = async (_, { body }) => {
  const source = /commit__([a-f0-9]+):/.exec(JSON.parse(body).query)[1];
  const state = await Bun.file(process.cwd() + "/.git-attribution-test").json();
  const {login, number} = state;
  return Response.json({data:{repo__0:{["commit__" + source]:{
    commitUrl:"https://github.com/owner/repo/commit/" + source,
    associatedPullRequests:{nodes:[{number,url:"https://github.com/owner/repo/pull/" + number,
      author:{login,url:"https://github.com/" + login}}]}
  }}}});
};
export default formatter;
`;
}

export async function frozenFixture(
  root: string,
  response = { login: "original", number: 123 },
) {
  const temp = await mkdtemp(join(tmpdir(), "capture-"));
  const checkout = join(temp, "checkout");
  try {
    await Bun.$`git worktree add --detach ${checkout} HEAD`.cwd(root).quiet();
    try {
      await Bun.write(
        join(checkout, ".git-attribution-test"),
        JSON.stringify(response),
      );
      const base = (
        await Bun.$`git rev-parse HEAD`.cwd(root).quiet().text()
      ).trim();
      return (await captureAttribution(
        checkout,
        async () => [],
        "owner/repo",
        base,
      ))!;
    } finally {
      await Bun.$`git worktree remove --force ${checkout}`.cwd(root).quiet();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
