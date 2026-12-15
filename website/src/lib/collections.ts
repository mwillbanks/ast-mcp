import { defineDocs } from "fumadocs-mdx/macro";

import build from "../../.source/collections-version.json";

// Changes whenever any content file changes (written by
// scripts/generate-data.ts). Importing it invalidates this module in the
// Bun dev server, which does not watch the query-suffixed content imports
// the macro transform emits; without it, edited MDX stays stale in dev.
void build;

/**
 * The docs collection, compiled by the Fumadocs MDX Bun plugin (see
 * scripts/mdx-preload.ts and scripts/mdx-plugin.ts). async: false keeps
 * the server source synchronous for prerendering and search generation;
 * the client entry still loads pages on demand.
 */
export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    async: false,
  },
});

export const docsClient = docs.client();
