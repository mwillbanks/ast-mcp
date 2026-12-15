import { defineConfig } from "fumadocs-mdx/config";

import { remarkMermaid } from "./scripts/remark-mermaid";

export default defineConfig({
  mdxOptions: {
    remarkPlugins: [remarkMermaid],
  },
});
