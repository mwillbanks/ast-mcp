interface PumpOptions {
  limit: number;
  signal?: AbortSignal;
  overflow: () => Error;
  yieldControl?: () => Promise<void>;
  abortProducer?: () => void;
}

function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Consume borrowed views sequentially. Empty reads also spend scheduling work. */
export async function pumpBytes(
  stream: ReadableStream<Uint8Array>,
  options: PumpOptions,
  consume: (view: Uint8Array) => Promise<void>,
): Promise<number> {
  const { signal, limit, yieldControl = yieldTurn } = options;
  const reader = stream.getReader();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      options.abortProducer?.();
    } finally {
      void reader.cancel().catch(() => {});
    }
  };
  signal?.addEventListener("abort", stop, { once: true });
  let size = 0;
  try {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(limit) || limit < 0) throw options.overflow();
    for (let reads = 0; ; reads++) {
      if (reads === 1024) {
        await yieldControl();
        signal?.throwIfAborted();
        reads = 0;
      }
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return size;
      if (!value.byteLength) continue;
      if (value.byteLength > limit - size) throw options.overflow();
      size += value.byteLength;
      await consume(value);
      signal?.throwIfAborted();
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

/** Pack fragments into pages only when the caller needs one contiguous value. */
export async function collectBytes(
  stream: ReadableStream<Uint8Array>,
  options: PumpOptions,
): Promise<Uint8Array> {
  const pages: Uint8Array[] = [];
  let page = new Uint8Array(0);
  let used = 0;
  const size = await pumpBytes(stream, options, async (view) => {
    for (let offset = 0; offset < view.length;) {
      if (used === page.length) {
        page = new Uint8Array(Math.min(options.limit, 64 * 1024));
        pages.push(page);
        used = 0;
      }
      const count = Math.min(page.length - used, view.length - offset);
      page.set(view.subarray(offset, offset + count), used);
      used += count;
      offset += count;
    }
  });
  if (pages.length <= 1) return page.subarray(0, used);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of pages) {
    bytes.set(part.subarray(0, size - offset), offset);
    offset += part.length;
  }
  return bytes;
}
