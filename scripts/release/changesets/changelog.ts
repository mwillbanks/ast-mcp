import { appendFile } from "node:fs/promises";

import github from "@changesets/changelog-github";
import type { ChangelogFunctions } from "@changesets/types";

import { parseReleaseSummary } from "./markdown.ts";

const changelog: ChangelogFunctions = {
  getDependencyReleaseLine: github.getDependencyReleaseLine,
  async getReleaseLine(changeset, type, options) {
    const summary = parseReleaseSummary(changeset.summary).summary;
    const capture = process.env.AST_MCP_CAPTURE;
    const replay = process.env.AST_MCP_ATTRIBUTION;
    if (!capture && !replay)
      return github.getReleaseLine({ ...changeset, summary }, type, options);

    // Let the pinned formatter linkify the base summary without consulting
    // GitHub. Only its attribution prefix can depend on live repository data.
    const { id, releases, commit } = changeset;
    const plain = await github.getReleaseLine(
      { id, releases, summary },
      type,
      options,
    );
    const start = "\n\n- ";
    if (!plain.startsWith(start))
      throw new Error("Unexpected changelog format");
    const text = plain.slice(start.length);
    const key = JSON.stringify([id, commit]);
    if (replay) {
      const prefixes = new Map<string, string>(
        JSON.parse(Buffer.from(replay, "base64url").toString()),
      );
      const prefix = prefixes.get(key);
      if (typeof prefix !== "string")
        throw new Error("Missing changeset attribution");
      return start + prefix + text;
    }
    const attributed = await github.getReleaseLine(
      { ...changeset, summary },
      type,
      options,
    );
    if (!attributed.startsWith(start) || !attributed.endsWith(text))
      throw new Error("Unexpected GitHub attribution format");
    const prefix = attributed.slice(start.length, -text.length);
    await appendFile(capture!, JSON.stringify([key, prefix]) + "\n");
    return attributed;
  },
};
export default changelog;
