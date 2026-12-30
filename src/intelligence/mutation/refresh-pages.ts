import { Database } from "bun:sqlite";

import {
  type RetrievalChunk,
  retrievalChunkStorageRow,
} from "../retrieval/index.ts";

type Row = Record<string, unknown>;
type Table = "artifacts" | "syntax_facts" | "chunks" | "relationships";

interface StagedRow {
  metadata: string;
  payload: string | null;
  content: Uint8Array | null;
}

/** Keep raw bytes in the private temporary pager, never in the manifest or parser queue. */
export function createRefreshPages(indexedAt: string) {
  const db = new Database(":memory:");
  try {
    db.exec(`
      PRAGMA temp_store = FILE;
      PRAGMA temp.cache_size = -2048;
      CREATE TEMP TABLE staged (
        kind TEXT NOT NULL,
        identity TEXT NOT NULL,
        metadata TEXT NOT NULL,
        payload TEXT,
        content BLOB,
        PRIMARY KEY (kind, identity)
      ) WITHOUT ROWID;
    `);
    const put = db.query(
      "INSERT OR REPLACE INTO staged VALUES (?, ?, ?, ?, ?)",
    );
    const select = db.query<StagedRow, [Table]>(
      "SELECT metadata, payload, content FROM staged WHERE kind = ? ORDER BY identity",
    );
    function* pages<T>(kind: Table, decode: (row: StagedRow) => T) {
      let page: T[] = [];
      let size = 0;
      for (const row of select.iterate(kind)) {
        const bytes =
          Buffer.byteLength(row.metadata) +
          Buffer.byteLength(row.payload ?? "") +
          (row.content?.length ?? 0);
        if (
          page.length &&
          (page.length >= 256 || size + bytes > 2 * 1024 * 1024)
        ) {
          yield page;
          page = [];
          size = 0;
        }
        page.push(decode(row));
        size += bytes;
      }
      if (page.length) yield page;
    }
    function table(kind: Exclude<Table, "chunks">) {
      return {
        push(row: Row) {
          const { content_bytes, payload_json, ...metadata } = row;
          put.run(
            kind,
            String(row.artifact_id),
            JSON.stringify(metadata),
            String(payload_json),
            (content_bytes as Uint8Array | null) ?? null,
          );
        },
        pages: () =>
          pages<Row>(kind, (row) => ({
            ...(JSON.parse(row.metadata) as Row),
            payload_json: row.payload,
            ...(kind === "artifacts" ? { content_bytes: row.content } : {}),
          })),
      };
    }
    const chunks = () =>
      pages("chunks", (row) => JSON.parse(row.metadata) as RetrievalChunk);
    return {
      artifacts: table("artifacts"),
      syntax: table("syntax_facts"),
      relationships: table("relationships"),
      chunks,
      addChunk(chunk: RetrievalChunk) {
        put.run("chunks", chunk.artifactId, JSON.stringify(chunk), null, null);
      },
      *chunkRows() {
        for (const page of chunks())
          yield page.map((chunk) => retrievalChunkStorageRow(chunk, indexedAt));
      },
      [Symbol.dispose]() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
