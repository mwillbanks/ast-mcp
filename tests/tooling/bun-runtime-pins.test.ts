import { expect, test } from "bun:test";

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

  expect(await repositoryText("docker/linux-coverage.Dockerfile")).toContain(
    `oven/bun:${version}@sha256:`,
  );
  expect(await repositoryText("docker/windows-wine-x64.Dockerfile")).toContain(
    `ARG BUN_VERSION=${version}\n`,
  );
  const wineScript = await repositoryText("scripts/testing/windows-local.sh");
  expect(wineScript).toContain(`wine-bun:debian13-${version}"`);
  expect(wineScript).toContain(
    `wine-bun-cache-${version?.replaceAll(".", "-")}"`,
  );

  let setupSteps = 0;
  for await (const path of new Bun.Glob(".github/workflows/*.y*ml").scan(
    root.pathname,
  )) {
    const workflow = Bun.YAML.parse(await repositoryText(path)) as {
      jobs: Record<string, { steps?: { uses?: string; with?: unknown }[] }>;
    };
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("oven-sh/setup-bun@")) {
          setupSteps++;
          expect(step.with).toMatchObject({
            "bun-version-file": "package.json",
          });
          expect(step.with).not.toHaveProperty("bun-version");
        }
      }
    }
  }
  expect(setupSteps).toBeGreaterThan(0);
});
