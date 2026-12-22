import { appendFile } from "node:fs/promises";

import {
  type Api,
  mainHistory,
  reconcileCanaries,
  reserveCanary,
} from "./canary-state.ts";
export const api: Api = async (path, method = "GET", body) => {
  const endpoint = "repos/" + process.env.GITHUB_REPOSITORY + "/" + path;
  const response = body
    ? await Bun.$`echo ${JSON.stringify(body)} | gh api --method ${method} ${endpoint} --input -`
        .quiet()
        .text()
    : await Bun.$`gh api ${endpoint}`.quiet().text();
  return response ? JSON.parse(response) : null;
};

if (import.meta.main) {
  const history = await mainHistory(process.cwd());
  if (Bun.argv[2] === "reconcile")
    await reconcileCanaries(
      api,
      history,
      process.env.GITHUB_EVENT_NAME === "push",
    );
  else if (Bun.argv[2] === "reserve") {
    const mode = await reserveCanary(
      api,
      history,
      process.env.SOURCE_SHA ?? "",
    );
    await appendFile(process.env.GITHUB_OUTPUT!, "mode=" + mode + "\n");
  } else throw new Error("Expected reserve or reconcile");
}
