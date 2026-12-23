import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");

export function qualificationPlan([output, ...options]: string[]) {
  const smoke = options.includes("--smoke");
  if (
    !output ||
    options.some(
      (value) =>
        !["--with-pm", "--compiled-only", "--direct-stdio", "--smoke"].includes(
          value,
        ),
    ) ||
    (smoke && options.length > 1) ||
    new Set(options).size !== options.length
  )
    throw new Error(
      "Usage: bun run scripts/build/qualify-standalone.ts <build-directory> [--smoke | --compiled-only --with-pm --direct-stdio]",
    );
  const binary = process.platform === "win32" ? "ast-mcp.exe" : "ast-mcp";
  const forms = [
    {
      name: "source",
      argv: [process.execPath, path.join(root, "bin/ast-mcp.ts")],
    },
    {
      name: "bundle",
      argv: [process.execPath, path.join(root, "dist/ast-mcp.js")],
    },
    { name: "aot", argv: [path.resolve(output, binary)] },
  ];
  return {
    forms:
      smoke || options.includes("--compiled-only") ? forms.slice(2) : forms,
    directStdio: smoke || options.includes("--direct-stdio"),
    withPm: options.includes("--with-pm"),
    smoke,
  };
}
