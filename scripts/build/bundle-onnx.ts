import assert from "node:assert/strict";
import { cp, copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

export async function bundleOnnx(
  packageDirectory: string,
  manifest: {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    overrides: Record<string, string>;
    scripts: Record<string, string>;
    bundleDependencies?: string[];
  },
) {
  const source = require.resolve("onnxruntime-node/package.json");
  const onnx = await Bun.file(source).json();
  assert.equal(
    onnx.version,
    "1.31.1",
    "Update the verified CUDA package with ONNX Runtime",
  );
  const requireOnnx = createRequire(source);
  const zipSource = requireOnnx.resolve("adm-zip/package.json");
  const zip = await Bun.file(zipSource).json();
  assert.equal(zip.name, "adm-zip");
  const nodeModules = path.join(packageDirectory, "node_modules");
  const destination = path.join(nodeModules, onnx.name);
  await mkdir(nodeModules, { recursive: true });
  await cp(path.dirname(source), destination, {
    recursive: true,
    filter: (entry) => {
      const relative = path.relative(path.dirname(source), entry);
      if (relative === "" || relative === "README.md") return true;
      const [directory] = relative.split(path.sep);
      return (
        (directory === "dist" || directory === "bin") &&
        !/^libonnxruntime_providers_(?:cuda|shared|tensorrt)[.]so$/u.test(
          path.basename(entry),
        )
      );
    },
  });
  await mkdir(path.join(destination, "script"));
  await copyFile(
    path.join(import.meta.dir, "run-onnx-cuda.cjs"),
    path.join(destination, "script", "install.cjs"),
  );
  await copyFile(
    path.join(import.meta.dir, "install-onnx-cuda.cjs"),
    path.join(destination, "script", "onnx-cuda.cjs"),
  );
  for (const notice of ["LICENSE", "ThirdPartyNotices.txt"])
    await copyFile(
      path.join(import.meta.dir, "onnx-notices", notice),
      path.join(destination, notice),
    );
  onnx.dependencies = {
    "adm-zip": zip.version,
    "onnxruntime-common": onnx.version,
  };
  delete onnx.scripts;
  delete onnx.devDependencies;
  await Bun.write(
    path.join(destination, "package.json"),
    JSON.stringify(onnx, null, 2) + "\n",
  );
  await cp(path.dirname(zipSource), path.join(nodeModules, zip.name), {
    recursive: true,
  });
  manifest.dependencies[onnx.name] = onnx.version;
  manifest.dependencies[zip.name] = zip.version;
  delete manifest.devDependencies[onnx.name];
  delete manifest.devDependencies[zip.name];
  delete manifest.overrides[onnx.name];
  manifest.scripts.postinstall =
    "node ./node_modules/onnxruntime-node/script/install.cjs";
  manifest.bundleDependencies = [
    ...(manifest.bundleDependencies ?? []),
    onnx.name,
    zip.name,
  ];
}
