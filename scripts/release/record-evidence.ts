import { appendFile } from "node:fs/promises";

import { api } from "./canary-controller.ts";
import { parseReleaseContext } from "./context.ts";
import { findEvidence, readEvidence, reserveEvidence } from "./evidence.ts";

const context = parseReleaseContext(process.env.RELEASE_CONTEXT ?? "");
const repository = process.env.GITHUB_REPOSITORY!;
const action = Bun.argv[2];
if (action === "reserve") {
  const receipt = JSON.parse(process.env.RECEIPT!);
  if (
    receipt.runId !== process.env.GITHUB_RUN_ID ||
    receipt.workflowSha !== process.env.GITHUB_SHA
  )
    throw new Error("Pending receipt must belong to the current run");
  await reserveEvidence(api, repository, context, receipt);
} else {
  if (action !== "lookup" && action !== "verify")
    throw new Error("Invalid evidence action");
  const verified = await (action === "lookup" ? findEvidence : readEvidence)(
    api,
    repository,
    context,
  );
  await appendFile(
    process.env.GITHUB_OUTPUT!,
    verified
      ? "mode=reuse\nevidence_url=" +
          verified.url +
          "\nreceipt=" +
          JSON.stringify(verified.receipt) +
          "\n"
      : "mode=qualify\n",
  );
}
