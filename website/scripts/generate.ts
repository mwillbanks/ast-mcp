import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

// Hash the content tree first: src/lib/collections.ts imports the version
// file, and the data generation below imports that module. The hash also
// invalidates the collections module in the Bun dev server on content
// changes (see collections.ts).
const contentDir = "content/docs";
const hash = createHash("sha256");
const files = (await readdir(contentDir, { recursive: true })).filter(
  (entry): entry is string => typeof entry === "string",
);
for (const file of files.sort()) {
  const path = join(contentDir, file);
  if (!(await stat(path)).isFile()) continue;
  hash.update(relative(contentDir, path));
  hash.update(await readFile(path));
}
await Bun.write(
  ".source/collections-version.json",
  JSON.stringify({ contentHash: hash.digest("hex") }),
);
// The MDX plugin compiles collections at import time; no code generation
// step remains. Generate the static site data for the client loader.
const child = Bun.spawn(
  [
    process.execPath,
    "run",
    "--preload",
    "./scripts/mdx-preload.ts",
    "scripts/generate-data.ts",
  ],
  { stdout: "inherit", stderr: "inherit" },
);
if ((await child.exited) !== 0)
  throw new Error("Documentation metadata generation failed");

export {};
