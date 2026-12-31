import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  stagePackWithBun,
  verifiedPackArchive,
} from "../../src/language-packs/archive.ts";
import {
  nativePackDescriptor,
  setupPackage,
} from "../../src/language-packs/catalog.ts";

test.each(["valid", "digest", "abort"])(
  "fragmented archive staging handles %s and removes incomplete output",
  async (mode) => {
    const stage = await mkdtemp(path.join(tmpdir(), "ast-mcp-fragments-"));
    const target = path.join(stage, "grammar.tgz");
    const bytes = Bun.gzipSync("test archive");
    const controller = new AbortController();
    let offset = 0;
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(output) {
        if (mode === "abort" && offset === 1) {
          controller.abort(new Error("cancelled archive"));
          return;
        }
        if (offset === bytes.length) return output.close();
        output.enqueue(bytes.subarray(offset, ++offset));
      },
      cancel() {
        cancelled++;
        return new Promise<void>(() => {});
      },
    });
    const network = mockFetch(() => new Response(body));
    try {
      const result = verifiedPackArchive(
        "https://fixture.invalid/fragmented",
        mode === "digest" ? "" : integrity(bytes),
        controller.signal,
        target,
      );
      if (mode === "valid") {
        await result;
        expect(await Bun.file(target).bytes()).toEqual(bytes);
      } else {
        await expect(result).rejects.toThrow(
          mode === "abort" ? "cancelled archive" : "integrity mismatch",
        );
        await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
      }
      if (mode === "abort") expect(cancelled).toBe(1);
      expect(body.locked).toBeFalse();
    } finally {
      network.mockRestore();
      await rm(stage, { recursive: true, force: true });
    }
  },
);

const integrity = (bytes: Uint8Array) =>
  createHash("sha512").update(bytes).digest("base64");

const mockFetch = (respond: (url: string) => Response) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => respond(String(input)),
      {
        preconnect: fetch.preconnect,
      },
    ),
  );

test("cancelled installs join child exit before the owner removes staging", async () => {
  const stage = await mkdtemp(path.join(tmpdir(), "ast-mcp-pack-abort-"));
  const controller = new AbortController();
  const bytes = Bun.gzipSync("fixture");
  const digest = integrity(bytes);
  const network = mockFetch(() => new Response(bytes));
  const reason = new Error("installer cancelled");
  const started = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<number>();
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    started.resolve();
    return { exited: exit.promise } as never;
  });
  let cleanupStarted = false;
  const outcome = stagePackWithBun(
    stage,
    { ...nativePackDescriptor("go", "linux", "x64")!, integrity: digest },
    controller.signal,
    { ...setupPackage, integrity: digest },
  )
    .finally(async () => {
      cleanupStarted = true;
      await rm(stage, { recursive: true, force: true });
    })
    .catch((error: unknown) => error);
  try {
    await Promise.race([started.promise, outcome]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[1]).toMatchObject({
      signal: controller.signal,
    });
    controller.abort(reason);
    await stat(path.join(stage, "grammar.tgz"));
    expect(cleanupStarted).toBeFalse();
    exit.resolve(143);
    expect(await outcome).toBe(reason);
    await expect(stat(stage)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    exit.resolve(143);
    await outcome;
    spawn.mockRestore();
    network.mockRestore();
  }
});

test("rejects archive HTTP failures and cancels a stream over its byte budget", async () => {
  const stage = await mkdtemp(path.join(tmpdir(), "ast-mcp-budget-"));
  const target = path.join(stage, "archive.tgz");
  let cancelled = false;
  const network = mockFetch((url) => {
    if (url.endsWith("/missing")) return new Response(null, { status: 404 });
    if (url.endsWith("/exact"))
      return new Response(new Uint8Array(16 * 1024 * 1024));
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  });
  try {
    const { signal } = new AbortController();
    await expect(
      verifiedPackArchive(
        "https://fixture.invalid/missing",
        "",
        signal,
        target,
      ),
    ).rejects.toThrow("HTTP 404");
    await expect(
      verifiedPackArchive("https://fixture.invalid/exact", "", signal, target),
    ).rejects.toThrow("integrity mismatch");
    await expect(
      verifiedPackArchive(
        "https://fixture.invalid/oversized",
        "",
        signal,
        target,
      ),
    ).rejects.toThrow("exceeds its size budget");
    expect(cancelled).toBe(true);
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(network).toHaveBeenCalledWith("https://fixture.invalid/oversized", {
      redirect: "error",
      signal,
    });
  } finally {
    network.mockRestore();
    await rm(stage, { recursive: true, force: true });
  }
});

test("stages only verified local tarballs with lifecycle scripts disabled", async () => {
  const pack = nativePackDescriptor("go", "linux", "x64")!;
  const asset = "test-only grammar bytes";
  const script = "echo ran > script-ran";
  const grammarBytes = await new Bun.Archive(
    {
      "package/package.json": JSON.stringify({
        name: pack.packageName,
        version: pack.version,
        dependencies: { [setupPackage.packageName]: "0.0.6" },
        scripts: { postinstall: script },
      }),
      ["package/" + pack.packagePath]: asset,
    },
    { compress: "gzip" },
  ).bytes();
  const setupBytes = await new Bun.Archive(
    {
      "package/package.json": JSON.stringify({
        name: setupPackage.packageName,
        version: "0.0.6",
        scripts: { postinstall: script },
      }),
    },
    { compress: "gzip" },
  ).bytes();
  // Corrupt only the final gzip length byte, then pin the corrupt digest.
  // This must fail in Bun extraction, not in the transport integrity guard.
  const invalidBytes = Uint8Array.from(grammarBytes);
  invalidBytes[invalidBytes.length - 1] = 1;
  const grammar = { ...pack, integrity: integrity(grammarBytes) };
  const setup = { ...setupPackage, integrity: integrity(setupBytes) };
  const good = await realpath(
    await mkdtemp(path.join(tmpdir(), "ast-mcp-stage-")),
  );
  const bad = await realpath(
    await mkdtemp(path.join(tmpdir(), "ast-mcp-stage-")),
  );
  const invalidUrl = "https://fixture.invalid/invalid";
  const network = mockFetch((url) => {
    if (url === grammar.url) return new Response(grammarBytes);
    if (url === setup.url) return new Response(setupBytes);
    if (url === invalidUrl) return new Response(invalidBytes);
    throw new Error("Unexpected archive request: " + url);
  });
  try {
    const { signal } = new AbortController();
    const installed = await stagePackWithBun(good, grammar, signal, setup);
    expect(await readFile(installed, "utf8")).toBe(asset);
    for (const packageName of [pack.packageName, setupPackage.packageName]) {
      await expect(
        stat(path.join(good, "node_modules", packageName, "script-ran")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(
      stagePackWithBun(
        bad,
        { ...pack, url: invalidUrl, integrity: integrity(invalidBytes) },
        signal,
        setup,
      ),
    ).rejects.toThrow("scripts-disabled Bun language pack install exited");
    expect(network).toHaveBeenCalledTimes(4);
  } finally {
    network.mockRestore();
    await Promise.all(
      [good, bad].map((dir) => rm(dir, { recursive: true, force: true })),
    );
  }
});
