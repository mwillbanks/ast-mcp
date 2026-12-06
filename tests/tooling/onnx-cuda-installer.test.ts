import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
type Download = { size: number; sha512: string };
type Archive = Download & { url: string };
type System = Pick<NodeJS.Process, "platform" | "arch" | "env">;

const { install, release, verifyDownload } =
  require("../../scripts/build/install-onnx-cuda.cjs") as {
    install(
      destination: string,
      fetchArchive: (url: string) => Promise<Response>,
      system: System,
      expected: Archive,
    ): Promise<void>;
    release: Readonly<Archive>;
    verifyDownload(
      response: Response,
      archive: string,
      expected: Download,
    ): Promise<void>;
  };

test("pins the verified Microsoft ONNX Runtime 1.31.1 CUDA archive", () => {
  expect(release).toEqual({
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.gpu.linux/1.31.1/microsoft.ml.onnxruntime.gpu.linux.1.31.1.nupkg",
    size: 244926281,
    sha512:
      "iB4gKnPUwfeJN01l5Yeuz40Uy1IM/8v1pj/DTrvslbqYNsMEBhw4Mp8LcJgDAGo7zkLlkSFqgJCV9zWXkMgdjQ==",
  });
});

test("requires the pinned CUDA checksum and size before extraction", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ast-mcp-cuda-test-"));
  try {
    const expected = {
      size: 3,
      sha512: createHash("sha512").update("abc").digest("base64"),
    };
    const valid = path.join(directory, "valid.nupkg");
    await verifyDownload(new Response("abc"), valid, expected);
    expect(await Bun.file(valid).text()).toBe("abc");
    await expect(
      verifyDownload(new Response(null, { status: 404 }), valid, expected),
    ).rejects.toThrow("Unable to download");
    for (const [body, error] of [
      ["abd", "checksum mismatch"],
      ["ab", "checksum mismatch"],
      ["abcd", "exceeds its pinned size"],
    ]) {
      await expect(
        verifyDownload(
          new Response(body),
          path.join(directory, body),
          expected,
        ),
      ).rejects.toThrow(error);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const libraries = [
  "libonnxruntime_providers_cuda.so",
  "libonnxruntime_providers_shared.so",
  "libonnxruntime_providers_tensorrt.so",
];
const linux: System = { platform: "linux", arch: "x64", env: {} };

function fixture(names: string[]) {
  const Zip = require("adm-zip") as new () => {
    addFile(name: string, content: Buffer): void;
    toBuffer(): Buffer;
  };
  const zip = new Zip();
  for (const name of names) {
    zip.addFile(`runtimes/linux-x64/native/${name}`, Buffer.from(name));
  }
  zip.addFile("unrelated.txt", Buffer.from("ignore"));
  const bytes = zip.toBuffer();
  const expected = {
    url: "https://fixture.invalid/cuda.nupkg",
    size: bytes.length,
    sha512: createHash("sha512").update(bytes).digest("base64"),
  };
  const fetchArchive = async (url: string) => {
    expect(url).toBe(expected.url);
    return new Response(new Uint8Array(bytes));
  };
  return { expected, fetchArchive };
}

test("extracts only the three CUDA libraries and removes the staging directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ast-mcp-cuda-test-"));
  try {
    const { expected, fetchArchive } = fixture(libraries);
    await install(directory, fetchArchive, linux, expected);
    expect((await readdir(directory)).sort()).toEqual(libraries);
    for (const name of libraries) {
      expect(await Bun.file(path.join(directory, name)).text()).toBe(name);
    }
    const incomplete = fixture(libraries.slice(0, 2));
    await expect(
      install(directory, incomplete.fetchArchive, linux, incomplete.expected),
    ).rejects.toThrow("missing " + libraries[2]);
    await expect(
      install(directory, fetchArchive, linux, { ...expected, sha512: "wrong" }),
    ).rejects.toThrow("checksum mismatch");
    expect((await readdir(directory)).sort()).toEqual(libraries);
    for (const name of libraries) {
      expect(await Bun.file(path.join(directory, name)).text()).toBe(name);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("skips unsupported systems and honors the CUDA policy before requesting the archive", async () => {
  const { expected } = fixture(libraries);
  const unexpectedDownload = async () => {
    throw new Error("Unexpected download");
  };
  for (const system of [
    { ...linux, platform: "darwin" as const },
    { ...linux, arch: "arm64" as const },
    { ...linux, env: { ONNXRUNTIME_NODE_INSTALL: "skip" } },
  ]) {
    await install("unused", unexpectedDownload, system, expected);
  }
  await expect(
    install(
      "unused",
      unexpectedDownload,
      { ...linux, env: { npm_config_onnxruntime_node_install_cuda: "cuda11" } },
      expected,
    ),
  ).rejects.toThrow("only the pinned CUDA 12 binaries");
});
