import { appendFile } from "node:fs/promises";

import { api } from "./canary-controller.ts";
import { parseReleaseContext } from "./context.ts";
import { readEvidence, recordEvidence } from "./evidence.ts";

const context = parseReleaseContext(process.env.RELEASE_CONTEXT ?? "");
const repository = process.env.GITHUB_REPOSITORY!;
await recordEvidence(
  api,
  repository,
  context,
  JSON.parse(process.env.RECEIPT!),
);
const { url } = await readEvidence(api, repository, context);
await appendFile(process.env.GITHUB_OUTPUT!, "evidence_url=" + url + "\n");
