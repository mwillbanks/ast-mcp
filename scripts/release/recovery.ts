import { join } from "node:path";

import platforms from "../../bin/npm-platforms.json";
import type { Evidence } from "./evidence.ts";
import { verifyNpmArchives } from "./npm-publication.ts";

// npm integrities cover the packed executables, not the standalone tarballs.
export async function standaloneDigest(matrix: string) {
  const manifest = new Bun.CryptoHasher("sha256");
  for (const target of Object.keys(platforms).sort()) {
    const name = "ast-mcp-" + target + ".tar.gz";
    const path = join(matrix, "standalone-bun-" + target, name);
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
    const checksum = (await Bun.file(path + ".sha256").text()).trim();
    const [digest, filename, ...extra] = checksum.split(/\s+/u);
    if (
      hash.digest("hex") !== digest ||
      filename?.replace(/^\*/u, "") !== name ||
      extra.length
    )
      throw new Error("Invalid standalone archive: " + target);
    manifest.update(checksum + "\n");
  }
  return manifest.digest("hex");
}

export async function verifyOriginalArtifacts(
  receipt: Evidence,
  report: string,
  packages?: { root: string; matrix: string },
) {
  const digest = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(report).arrayBuffer())
    .digest("hex");
  if (
    receipt.context.channel !== "stable" ||
    digest !== receipt.benchmarkSha256
  )
    throw new Error("Benchmark does not match verified stable evidence");
  if (!packages) return;
  const { archives } = await verifyNpmArchives(packages.root, packages.matrix);
  if (
    archives.some(({ name, integrity }) => receipt.packages[name] !== integrity)
  )
    throw new Error("Package does not match verified stable evidence");
  if ((await standaloneDigest(packages.matrix)) !== receipt.standaloneSha256)
    throw new Error(
      "Standalone matrix does not match verified stable evidence",
    );
}

export async function runRecovery(
  action: string | undefined,
  receipt: string,
  root: string,
) {
  if (action !== "assets" && action !== "docs")
    throw new Error("Unknown recovery action");
  await verifyOriginalArtifacts(
    JSON.parse(receipt),
    join(root, "release-benchmarks/release-benchmarks.json"),
    action === "assets"
      ? {
          root: join(root, "package-artifact/ast-mcp.tgz"),
          matrix: join(root, "standalone-matrix"),
        }
      : undefined,
  );
}

if (import.meta.main)
  await runRecovery(Bun.argv[2], process.env.RECEIPT!, process.cwd());
