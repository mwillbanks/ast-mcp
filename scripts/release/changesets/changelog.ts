import github from "@changesets/changelog-github";
import type { ChangelogFunctions } from "@changesets/types";

import { parseReleaseSummary } from "./markdown.ts";

const changelog: ChangelogFunctions = {
  getDependencyReleaseLine: github.getDependencyReleaseLine,
  getReleaseLine: (changeset, type, options) =>
    github.getReleaseLine(
      { ...changeset, summary: parseReleaseSummary(changeset.summary).summary },
      type,
      options,
    ),
};
export default changelog;
