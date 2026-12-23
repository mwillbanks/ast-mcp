import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { canarySnapshotTag, canaryVersion } from "../identity.ts";
import { rootPackage, runChangesetsVersion } from "./config.ts";
import { readReleasePlan } from "./plan.ts";

export async function createCanarySnapshot(
  root: string,
  sourceSha: string,
): Promise<string> {
  const tag = canarySnapshotTag(sourceSha);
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
    for (const id of plan.changesetIds) {
      const file = id + ".md";
      const destination = join(directory, file);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(root, ".changeset", file), destination);
    }
    if (!plan.nextVersion)
      await writeFile(
        join(directory, "canary.md"),
        `---\n"${rootPackage}": patch\n---\nCanary only.\n`,
      );
    await runChangesetsVersion(scratch, tag);
    const { version } = await Bun.file(manifest).json();
    if (version !== canaryVersion(sourceSha))
      throw new Error("Unexpected Changesets snapshot version");
    return version;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
