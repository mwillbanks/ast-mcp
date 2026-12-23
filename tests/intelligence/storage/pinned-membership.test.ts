import { expect, mock, test } from "bun:test";

import type { Table } from "@lancedb/lancedb";

import type {
  LanceTableName,
  ReaderPin,
} from "../../../src/intelligence/contracts/storage.ts";
import {
  type LanceIntelligenceStore,
  PinnedGenerationReader,
  ReaderPinExpiredError,
} from "../../../src/intelligence/storage/store.ts";

function fixture(generationId = "first", missing = false) {
  let now = 0;
  const links = mock(async (_options: { timeoutMs?: number }) => [
    { artifact_id: "a'b" },
    { artifact_id: "c" },
  ]);
  const filter = mock((_predicate: string) => ({ toArray: links }));
  const select = mock((_columns: string[]) => ({ where: filter }));
  const version = mock(async () => 1);
  const reads: { predicate?: string; limit?: number; timeoutMs?: number }[] =
    [];
  const data = {
    version,
    close() {},
    query() {
      const read: (typeof reads)[number] = {};
      return {
        where(predicate: string) {
          read.predicate = predicate;
          return this;
        },
        limit(limit: number) {
          read.limit = limit;
          return this;
        },
        async toArray({ timeoutMs }: { timeoutMs?: number }) {
          reads.push({ ...read, timeoutMs });
          return [];
        },
      };
    },
  };
  const tables = new Map<LanceTableName, Table>();
  const tableVersions = ["chunks", "graph_nodes"].map((table) => ({
    table,
    version: 1,
  }));
  for (const name of ["chunks", "graph_nodes"] as const)
    tables.set(name, data as unknown as Table);
  if (!missing)
    tables.set("generation_artifacts", {
      query: () => ({ select }),
      close() {},
    } as unknown as Table);
  const reader = new PinnedGenerationReader(
    { async releaseReaderPin() {} } as unknown as LanceIntelligenceStore,
    {
      generationId,
      tableVersions,
      publicationProtocol: "reservation-v2",
      expiresAt: new Date(1000).toISOString(),
    } as ReaderPin,
    tables,
    () => new Date(now),
  );
  return {
    reader,
    reads,
    links,
    filter,
    select,
    version,
    expire() {
      now = 1000;
    },
  };
}

test("reuse membership only within a pinned table and apply each caller's filter and bounds", async () => {
  const { reader, links, filter, select, reads, version } = fixture();
  await reader.rows("chunks", "x OR y", { limit: 1, timeoutMs: 40 });
  await reader.rows("chunks", "z", { limit: 3, timeoutMs: 25 });
  await reader.rows("graph_nodes");
  expect(links).toHaveBeenCalledTimes(2);
  expect(links).toHaveBeenNthCalledWith(1, { timeoutMs: 40 });
  expect(select.mock.calls).toEqual([[["artifact_id"]], [["artifact_id"]]]);
  expect(filter.mock.calls).toEqual([
    ["generation_id = 'first' AND table_name = 'chunks'"],
    ["generation_id = 'first' AND table_name = 'graph_nodes'"],
  ]);
  expect(reads).toEqual([
    {
      predicate: "(x OR y) AND (artifact_id IN ('a''b','c'))",
      limit: 1,
      timeoutMs: 40,
    },
    {
      predicate: "(z) AND (artifact_id IN ('a''b','c'))",
      limit: 3,
      timeoutMs: 25,
    },
    { predicate: "node_id IN ('a''b','c')", timeoutMs: undefined },
  ]);
  version.mockResolvedValueOnce(2);
  await expect(reader.rows("chunks")).rejects.toThrow("Pinned table version");
  await reader.close();
  await expect(reader.rows("chunks")).rejects.toThrow("already closed");
});

test("retry failed manifests and cache empty membership without reading data", async () => {
  const { reader, links, reads } = fixture();
  links.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce([]);
  await expect(reader.rows("chunks")).rejects.toThrow("timeout");
  expect(await reader.rows("chunks")).toEqual([]);
  expect(await reader.rows("chunks")).toEqual([]);
  expect(links).toHaveBeenCalledTimes(2);
  expect(reads).toEqual([]);
  await reader.close();
  const missing = fixture("missing", true);
  await expect(missing.reader.rows("chunks")).rejects.toThrow(
    "manifest is unavailable",
  );
  await missing.reader.close();
});

test("isolate readers across generations and expire warm membership at the deadline", async () => {
  const first = fixture();
  const second = fixture("second");
  await first.reader.rows("chunks");
  second.links.mockResolvedValueOnce([]);
  await second.reader.rows("chunks");
  expect(second.filter).toHaveBeenCalledWith(
    "generation_id = 'second' AND table_name = 'chunks'",
  );
  expect(second.reads).toEqual([]);
  first.expire();
  await expect(first.reader.rows("chunks")).rejects.toBeInstanceOf(
    ReaderPinExpiredError,
  );
  await second.reader.close();
});
