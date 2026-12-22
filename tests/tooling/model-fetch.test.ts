import { expect, test } from "bun:test";

import { modelFetch } from "../../scripts/validation/model-fetch.ts";

test("model qualification respects Hub throttling and preserves the final error", async () => {
  for (const [headers, delay] of [
    [{ "retry-after": "2" }, 3000],
    [{ ratelimit: '"resolvers";r=0;t=15' }, 16000],
    [{}, 301000],
  ] as const) {
    const waits: number[] = [];
    const first = new Response("limited", { status: 429, headers });
    const final = new Response(null, { status: 429 });
    const requests: string[] = [];
    const fetchFile = modelFetch(
      async (url, init) => {
        requests.push(String(url));
        expect(init?.method).toBe("GET");
        return requests.length === 1 ? first : final;
      },
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(await fetchFile("model", { method: "GET" })).toBe(final);
    expect(first.bodyUsed).toBe(true);
    expect(requests).toEqual(["model", "model"]);
    expect(waits).toEqual([delay]);
  }
});

test("model qualification passes through other responses and excessive waits", async () => {
  for (const status of [200, 403, 429, 500]) {
    const response = new Response(null, {
      status,
      headers: { "retry-after": "600" },
    });
    const fetchFile = modelFetch(
      async () => response,
      async () => {
        throw new Error("unexpected retry");
      },
    );
    expect(await fetchFile("model")).toBe(response);
  }
});
