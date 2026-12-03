import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { managedStorageFilter } from "../../../src/intelligence/workspace/storage.ts";

test("managed storage exclusions preserve checkout aliases and lexical source boundaries", async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-storage-paths-")),
  );
  try {
    const checkout = path.join(root, "checkout");
    const alias = path.join(root, "checkout-alias");
    const storage = path.join(checkout, "index");
    const external = path.join(root, "external");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await mkdir(storage, { recursive: true });
    await mkdir(external);
    await symlink(checkout, alias, linkType);
    const selected = managedStorageFilter(checkout, path.join(alias, "index"));
    expect(selected(path.join(storage, "table.lance"))).toBeTrue();
    expect(selected(path.join(alias, "index", "table.lance"))).toBeTrue();
    expect(selected("index/table.lance")).toBeTrue();
    expect(selected("index-source.ts")).toBeFalse();
    expect(selected(".ast-mcp/state")).toBeTrue();
    expect(selected("src/value.ts")).toBeFalse();

    const aliasedCheckout = managedStorageFilter(alias, storage);
    expect(aliasedCheckout("index/table.lance")).toBeTrue();
    expect(aliasedCheckout(path.join(storage, "table.lance"))).toBeTrue();

    await symlink(storage, path.join(checkout, "source-link"), linkType);
    expect(selected("source-link/value.ts")).toBeFalse();
    await symlink(external, path.join(checkout, "selected-link"), linkType);
    const linkedStorage = managedStorageFilter(
      checkout,
      path.join(checkout, "selected-link"),
    );
    expect(linkedStorage("selected-link/table.lance")).toBeTrue();
    expect(linkedStorage("src/value.ts")).toBeFalse();
    expect(linkedStorage(path.join(external, "value.ts"))).toBeFalse();

    const outsideStorage = managedStorageFilter(checkout, external);
    expect(outsideStorage("src/value.ts")).toBeFalse();
    expect(outsideStorage(path.join(external, "value.ts"))).toBeFalse();
    expect(
      managedStorageFilter(checkout, checkout)("src/value.ts"),
    ).toBeFalse();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
