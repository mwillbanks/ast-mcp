const { createHash } = require("node:crypto");
const { createWriteStream } = require("node:fs");
const { mkdtemp, rename, rm, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const release = Object.freeze({
  url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.gpu.linux/1.31.1/microsoft.ml.onnxruntime.gpu.linux.1.31.1.nupkg",
  size: 244926281,
  sha512:
    "iB4gKnPUwfeJN01l5Yeuz40Uy1IM/8v1pj/DTrvslbqYNsMEBhw4Mp8LcJgDAGo7zkLlkSFqgJCV9zWXkMgdjQ==",
});
const libraries = [
  "libonnxruntime_providers_cuda.so",
  "libonnxruntime_providers_shared.so",
  "libonnxruntime_providers_tensorrt.so",
];

async function verifyDownload(response, archive, expected) {
  if (!response.ok || !response.body)
    throw new Error("Unable to download the pinned ONNX CUDA package");
  let bytes = 0;
  const sha512 = createHash("sha512");
  const verify = new Transform({
    transform(chunk, _, callback) {
      bytes += chunk.length;
      if (bytes > expected.size)
        return callback(new Error("ONNX CUDA package exceeds its pinned size"));
      sha512.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body),
    verify,
    createWriteStream(archive, { flags: "wx", mode: 0o600 }),
  );
  if (bytes !== expected.size || sha512.digest("base64") !== expected.sha512)
    throw new Error("ONNX CUDA package checksum mismatch");
}

async function install(
  destination,
  fetchArchive,
  system = process,
  expected = release,
) {
  if (system.platform !== "linux" || system.arch !== "x64") return;
  const flag =
    system.env.ONNXRUNTIME_NODE_INSTALL ??
    system.env.npm_config_onnxruntime_node_install ??
    system.env.ONNXRUNTIME_NODE_INSTALL_CUDA ??
    system.env.npm_config_onnxruntime_node_install_cuda;
  if (flag === "skip") return;
  if (flag && flag !== "cuda12" && flag !== "true")
    throw new Error("ONNX installs support only the pinned CUDA 12 binaries");

  const stage = await mkdtemp(join(destination, ".ast-mcp-onnx-cuda-"));
  try {
    const archive = join(stage, "cuda.nupkg");
    await verifyDownload(await fetchArchive(expected.url), archive, expected);
    const AdmZip = require("adm-zip");
    const zip = new AdmZip(archive);
    for (const name of libraries) {
      const entry = zip.getEntry("runtimes/linux-x64/native/" + name);
      if (!entry || entry.isDirectory)
        throw new Error("Pinned ONNX CUDA package is missing " + name);
      await writeFile(join(stage, name), entry.getData(), {
        flag: "wx",
        mode: 0o644,
      });
    }
    for (const name of libraries)
      await rename(join(stage, name), join(destination, name));
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
}

module.exports = { install, release, verifyDownload };
