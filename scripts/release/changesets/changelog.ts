import github from "@changesets/changelog-github";
import type { ChangelogFunctions } from "@changesets/types";

const changelog: ChangelogFunctions = {
  getDependencyReleaseLine: github.getDependencyReleaseLine,
  getReleaseLine: (changeset, type, options) =>
    github.getReleaseLine(changeset, type, options),
};
export default changelog;
