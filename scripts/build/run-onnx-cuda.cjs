const { join } = require("node:path");
const { install } = require("./onnx-cuda.cjs");

const destination = join(__dirname, "..", "bin", "napi-v6", "linux", "x64");
install(destination, (url) =>
  fetch(url, { redirect: "error", signal: AbortSignal.timeout(300_000) }),
).catch((error) => {
  console.error("ONNX CUDA: " + error.message);
  process.exitCode = 1;
});
