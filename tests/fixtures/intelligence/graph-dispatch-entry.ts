import type { GraphIntelligence } from "../../../src/server/project-runtimes.ts";
import type { IntelligenceToolService } from "../../../src/tools/intelligence.ts";

export async function createGraphIntelligence(): Promise<GraphIntelligence> {
  return {
    run(config, _resolution, workspace, operation) {
      return operation({
        graphDiff: async (...args) => ({ config, workspace, args }),
      } as IntelligenceToolService);
    },
    async close() {},
  };
}
