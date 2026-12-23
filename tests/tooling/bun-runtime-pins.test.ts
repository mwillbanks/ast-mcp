import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);

function repositoryText(path: string): Promise<string> {
  return Bun.file(new URL(path, root)).text();
}

test("active Bun pins follow the root package manager", async () => {
  const manifest = JSON.parse(await repositoryText("package.json"));
  const website = JSON.parse(await repositoryText("website/package.json"));
  const version = manifest.packageManager.match(/^bun@(\d+\.\d+\.\d+)$/)?.[1];
  expect(version).toBeDefined();
  expect(website.packageManager).toBe(manifest.packageManager);
  for (const pkg of [manifest, website]) {
    expect(pkg.devDependencies["@types/bun"]).toBe(`~${version}`);
  }

  const linuxContainer = await repositoryText(
    "docker/linux-coverage.Dockerfile",
  );
  expect(linuxContainer).toContain(`oven/bun:${version}@sha256:`);
  expect(linuxContainer).toMatch(
    /oven\/bun:[\d.]+@sha256:[a-f0-9]{64} AS base/m,
  );
  const windowsContainer = await repositoryText(
    "docker/windows-wine-x64.Dockerfile",
  );
  expect(windowsContainer).toContain(`ARG BUN_VERSION=${version}\n`);
  expect(windowsContainer).toMatch(/^ARG BUN_SHA256=[a-f0-9]{64}$/m);
  expect(windowsContainer).toContain(
    'echo "${BUN_SHA256}  /tmp/bun-windows-x64.zip" | sha256sum --check',
  );
  const wineScript = await repositoryText("scripts/testing/windows-local.sh");
  expect(wineScript).toContain(`wine-bun:debian13-${version}"`);
  expect(wineScript).toContain(
    `wine-bun-cache-${version?.replaceAll(".", "-")}"`,
  );

  let setupSteps = 0;
  for await (const path of new Bun.Glob(".github/workflows/*.y*ml").scan(
    fileURLToPath(root),
  )) {
    const workflow = Bun.YAML.parse(await repositoryText(path)) as {
      jobs: Record<
        string,
        { steps?: { uses?: string; with?: unknown; if?: string }[] }
      >;
    };
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("oven-sh/setup-bun@")) {
          setupSteps++;
          const historical =
            job === workflow.jobs["release-proof"] &&
            step.if === "inputs.stable_sha != '' || inputs.canary_sha != ''";
          expect(step.with).toMatchObject({
            "bun-version-file": historical
              ? "${{ runner.temp }}/generator/package.json"
              : "package.json",
          });
          expect(step.with).not.toHaveProperty("bun-version");
        }
      }
    }
  }
  expect(setupSteps).toBeGreaterThan(0);
});
