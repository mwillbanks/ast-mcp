import { defineDocs } from "fumadocs-mdx/macro";

import build from "../../.source/collections-version.json";

// Changes whenever any content file changes (written by scripts/generate.ts).
// Importing it invalidates this module in the
// Bun dev server, which does not watch the query-suffixed content imports
// the macro transform emits; without it, edited MDX stays stale in dev.
void build;

/**
 * The docs collection, compiled by the Fumadocs MDX Bun plugin (see
 * scripts/mdx-preload.ts and scripts/mdx-plugin.ts). The default async
 * collection keeps browser pages lazy; the server source still provides
 * the synchronous page list prerendering and search generation use.
 */
export const docs = defineDocs({
  dir: "content/docs",
});

export const docsClient = docs.client();
