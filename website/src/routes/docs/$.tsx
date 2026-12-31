import { createRoute, notFound } from "@tanstack/react-router";
import site from "collections/site.json";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/layouts/docs/page";
import {
  TOCPopover,
  TOCProvider,
} from "fumadocs-ui/layouts/docs/page/slots/toc";
import { Suspense, use } from "react";

import { getMDXComponents } from "@/components/mdx";
import { isToolReference, ToolTOC } from "@/components/tool-reference";
import { docsClient } from "@/lib/collections";
import { baseOptions } from "@/lib/layout.shared";

import { Route as rootRoute } from "../__root";

export const Route = createRoute({
  getParentRoute: () => rootRoute,
  path: "docs/$",
  component: Page,
  loader: async ({ params }) => {
    const url =
      "/docs" + (params._splat ? "/" + params._splat.replace(/\/$/, "") : "");
    const page = site.pages.find((page) => page.url === url);
    if (!page) throw notFound();
    await docsClient.getPage(page.path)?.preload();
    return page;
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? [
          { title: loaderData.title + " | AST MCP" },
          { name: "description", content: loaderData.description },
        ]
      : [],
  }),
});

function ToolSidebar() {
  return (
    <aside
      id="nd-toc"
      className="sticky top-(--fd-docs-row-1) h-[calc(var(--fd-docs-height)-var(--fd-docs-row-1))] overflow-auto [grid-area:toc] w-(--fd-toc-width) pt-12 pe-4 pb-2 xl:layout:[--fd-toc-width:268px] max-xl:hidden"
    >
      <ToolTOC />
    </aside>
  );
}

function Page() {
  const { path, title, description } = Route.useLoaderData();
  const { pageTree } = useFumadocsLoader({
    pageTree: { ...site.pageTree, $fumadocs_loader: "page-tree" as const },
  });
  const doc = docsClient.getPage(path);
  if (!doc) throw notFound();
  const { toc } = use(doc.load());
  const MDX = doc.body;
  return (
    <DocsLayout {...baseOptions()} tree={pageTree}>
      <Suspense>
        <DocsPage
          toc={toc}
          slots={
            isToolReference(toc)
              ? {
                  toc: {
                    provider: TOCProvider,
                    main: ToolSidebar,
                    popover: TOCPopover,
                  },
                }
              : undefined
          }
        >
          <DocsTitle>{title}</DocsTitle>
          <DocsDescription>{description}</DocsDescription>
          <DocsBody>
            <MDX components={getMDXComponents()} />
          </DocsBody>
        </DocsPage>
      </Suspense>
    </DocsLayout>
  );
}
