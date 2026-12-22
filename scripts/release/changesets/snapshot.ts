import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rootPackage, runChangesetsVersion } from "./config.ts";
import { readReleasePlan } from "./plan.ts";

export async function createCanarySnapshot(
  root: string,
  sourceSha: string,
): Promise<string> {
  if (!/^[0-9a-f]{40}$/u.test(sourceSha))
    throw new Error("Expected a full lowercase source SHA");
  const plan = await readReleasePlan(root);
  const scratch = await mkdtemp(join(tmpdir(), "ast-mcp-snapshot-"));
  try {
    const directory = join(scratch, ".changeset");
    await mkdir(directory);
    const manifest = join(scratch, "package.json");
    await copyFile(join(root, "package.json"), manifest);
    const config = await Bun.file(join(root, ".changeset/config.json")).json();
    await writeFile(
      join(directory, "config.json"),
      JSON.stringify({ ...config, changelog: false }),
    );
    // Empty intent never bumps a package. Preserve it only in the stable checkout.
    for (const id of plan.changesetIds)
      await copyFile(
        join(root, ".changeset", id + ".md"),
        join(directory, id + ".md"),
      );
    if (!plan.nextVersion)
      await writeFile(
        join(directory, "canary.md"),
        `---\n"${rootPackage}": patch\n---\nCanary only.\n`,
      );
    const tag = "canary-g" + sourceSha;
    await runChangesetsVersion(scratch, tag);
    const { version } = await Bun.file(manifest).json();
    if (version !== "0.0.0-" + tag)
      throw new Error("Unexpected Changesets snapshot version");
    return version;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
