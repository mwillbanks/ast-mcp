import { appendFile } from "node:fs/promises";

import {
  type Api,
  mainHistory,
  reconcileCanaries,
  reserveCanary,
} from "./canary-state.ts";
export function githubApi(command: string[]): Api {
  return async (path, method = "GET", body) => {
    const endpoint = "repos/" + process.env.GITHUB_REPOSITORY + "/" + path;
    const response = body
      ? await Bun.$`echo ${JSON.stringify(body)} | ${command} api --method ${method} ${endpoint} --input -`
          .quiet()
          .text()
      : await Bun.$`${command} api ${endpoint}`.quiet().text();
    return response ? JSON.parse(response) : null;
  };
}
export const api = githubApi(["gh"]);
export async function runController(
  action: string | undefined,
  history: string[],
  request: Api = api,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (action === "reconcile")
    await reconcileCanaries(request, history, env.GITHUB_EVENT_NAME === "push");
  else if (action === "reserve") {
    const mode = await reserveCanary(request, history, env.SOURCE_SHA ?? "");
    await appendFile(env.GITHUB_OUTPUT!, "mode=" + mode + "\n");
  } else throw new Error("Expected reserve or reconcile");
}

if (import.meta.main)
  await runController(Bun.argv[2], await mainHistory(process.cwd()));
