import { strict as assert } from "node:assert";
import { readFile, writeFile } from "node:fs/promises";

import {
  analyzeInfraLanguage,
  closeInfraLanguageWorker,
} from "../../../../../src/intelligence/languages/infra/index.ts";
import { normalizeHashFields } from "../../../../support/hash-fields.ts";

const root = import.meta.dir;
const files = {
  bash: "bash.sh",
  fortran: "fortran.f90",
  hcl: "hcl.tf",
  powershell: "powershell.ps1",
  sql: "sql.sql",
  systemverilog: "systemverilog.sv",
  verilog: "verilog.v",
} as const;
const golden = JSON.parse(await readFile(`${root}/native-golden.json`, "utf8"));
const cases: Record<string, unknown> = {};
for (const [languageId, file] of Object.entries(files))
  cases[languageId] = await analyzeInfraLanguage({
    languageId: languageId as keyof typeof files,
    source: await readFile(`${root}/${file}`, "utf8"),
  });
await closeInfraLanguageWorker();
const normalized = normalizeHashFields(cases);
if (process.argv.includes("--write")) {
  await writeFile(
    `${root}/native-golden.json`,
    `${JSON.stringify({ ...golden, cases: normalized }, null, 2)}\n`,
  );
} else {
  assert.deepEqual(normalized, normalizeHashFields(golden.cases));
}
