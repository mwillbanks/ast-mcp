import { expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { localCoordinationRoot } from "../../src/runtime/local-coordination-root.ts";
import * as access from "../../src/runtime/mac-file-access.ts";

test.skipIf(process.platform === "win32")(
  "selects a private native coordination directory on Darwin",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-native-root-"),
    );
    const acl = spyOn(access, "macPathHasNoAcl").mockReturnValue(true);
    const volume = spyOn(access, "macVolumeEnforcesOwnership").mockReturnValue(
      true,
    );
    try {
      const canonical = await realpath(directory);
      expect(
        await localCoordinationRoot("darwin", async (file, args, options) => {
          expect(file).toBe("/usr/bin/getconf");
          expect(args).toEqual(["DARWIN_USER_TEMP_DIR"]);
          expect(options.env).toEqual({});
          return { stdout: directory + "\n" };
        }),
      ).toBe(canonical);
      expect(acl).toHaveBeenCalledWith(canonical);
      expect(volume).toHaveBeenCalledWith(canonical);

      volume.mockReturnValue(false);
      await expect(
        localCoordinationRoot("darwin", async () => ({ stdout: directory })),
      ).rejects.toMatchObject({
        code: "coordination_store_unavailable",
        details: {
          path: directory,
          cause: "Native temporary directory is not private",
        },
        retryable: false,
      });
    } finally {
      acl.mockRestore();
      volume.mockRestore();
      await rm(directory, { force: true, recursive: true });
    }
  },
);

test("returns actionable errors for missing or relative Darwin locations", async () => {
  await expect(
    localCoordinationRoot("darwin", async () => {
      throw new Error("lookup failed");
    }),
  ).rejects.toMatchObject({
    code: "coordination_store_unavailable",
    details: {
      path: "/usr/bin/getconf DARWIN_USER_TEMP_DIR",
      cause: "lookup failed",
    },
  });
  await expect(
    localCoordinationRoot("darwin", async () => ({ stdout: "relative" })),
  ).rejects.toMatchObject({
    code: "coordination_store_unavailable",
    details: {
      path: "relative",
      cause: "Native temporary directory is not absolute",
    },
  });
  await expect(
    localCoordinationRoot("linux", async () => {
      throw new Error("Unexpected Darwin lookup on Linux");
    }),
  ).resolves.toBe("/tmp");
});
