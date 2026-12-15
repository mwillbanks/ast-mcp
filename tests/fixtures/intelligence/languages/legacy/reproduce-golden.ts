import assert from "node:assert/strict";

import {
  analyzeLegacyLanguage,
  closeLegacyLanguageWorker,
  type LegacyLanguageId,
} from "../../../../../src/intelligence/languages/legacy/index.ts";
import { normalizeHashFields } from "../../../../support/hash-fields.ts";

const directory = new URL(".", import.meta.url);
const goldenUrl = new URL("native-golden.json", directory);
const golden = await Bun.file(goldenUrl).json();
const fixtures: Record<LegacyLanguageId, string> = {
  "common-lisp": "common-lisp.lisp",
  dreammaker: "dreammaker.dm",
  ocaml: "ocaml.ml",
  pascal: "pascal.pas",
  "robot-framework": "robot.robot",
};

try {
  const languages: Record<string, unknown> = {};
  for (const id of Object.keys(fixtures) as LegacyLanguageId[]) {
    const source = await Bun.file(new URL(fixtures[id], directory)).text();
    languages[id] = await analyzeLegacyLanguage({ languageId: id, source });
  }

  const provenance = { ...golden.provenance };
  delete provenance.fixtureChecksums;
  const reproduced = {
    languages: normalizeHashFields(languages),
    provenance,
    schemaVersion: golden.schemaVersion,
    unsupported: golden.unsupported,
  };
  if (process.argv.includes("--write")) {
    await Bun.write(goldenUrl, `${JSON.stringify(reproduced, null, 2)}\n`);
  } else {
    assert.deepEqual(
      normalizeHashFields(reproduced.languages),
      normalizeHashFields(golden.languages),
    );
    assert.equal(reproduced.schemaVersion, golden.schemaVersion);
  }
} finally {
  await closeLegacyLanguageWorker();
}
