import { join } from "node:path";

import { getReleasePlan } from "@changesets/get-release-plan";

import { rootPackage } from "./config.ts";

export interface ReleasePlan {
  currentVersion: string;
  nextVersion: string | null;
  changesetIds: string[];
  emptyChangesetIds: string[];
}
export async function readReleasePlan(root: string): Promise<ReleasePlan> {
  const manifest = await Bun.file(join(root, "package.json")).json();
  if (
    manifest.name !== rootPackage ||
    manifest.workspaces ||
    manifest.private ||
    !/^\d+\.\d+\.\d+$/u.test(manifest.version)
  )
    throw new Error("Expected a single stable ast-mcp package");
  const { releases, changesets, preState } = await getReleasePlan(root);
  if (preState || releases.some((release) => release.name !== rootPackage))
    throw new Error("Only stable root releases are supported");
  const changesetIds: string[] = [];
  const emptyChangesetIds: string[] = [];
  for (const { id, releases: bumps, summary } of changesets) {
    if (!bumps.length) emptyChangesetIds.push(id);
    else if (
      bumps.length === 1 &&
      bumps[0].name === rootPackage &&
      bumps[0].type !== "none" &&
      summary.trim()
    )
      changesetIds.push(id);
    else throw new Error(`Invalid root changeset: ${id}`);
  }
  return {
    currentVersion: manifest.version,
    nextVersion: releases[0]?.newVersion ?? null,
    changesetIds: changesetIds.sort(),
    emptyChangesetIds: emptyChangesetIds.sort(),
  };
}
