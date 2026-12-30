import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { FSWatcher } from "node:fs";
import * as fs from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { withCheckoutAdmission } from "../../src/runtime/checkout-admission.ts";
import { acquireTransactionLock } from "../../src/runtime/transaction-lock.ts";

const admissionUrl = new URL(
  "../../src/runtime/checkout-admission.ts",
  import.meta.url,
).href;

function contender(checkout: string, label: string) {
  const script = `
    import { spyOn } from "bun:test";
    import * as fs from "node:fs";
    import { appendFile } from "node:fs/promises";
    import { withCheckoutAdmission } from ${JSON.stringify(admissionUrl)};
    const checkout = ${JSON.stringify(checkout)};
    const watch = fs.watch;
    spyOn(fs, "watch").mockImplementation((...args) => {
      if (args[0] === checkout + ".admission") process.stdout.write("1");
      return watch(...args);
    });
    await withCheckoutAdmission(checkout, { deadline: Date.now() + 10000 },
      async () => appendFile(checkout + ".order", ${JSON.stringify(label + "\n")}));
  `;
  return Bun.spawn([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

// Admission installs its watcher after publishing the ticket and releasing
// the enqueue lock. Observe that call, not lossy filesystem notifications.
async function expectPublished(child: ReturnType<typeof contender>) {
  const output = child.stdout.getReader();
  try {
    const marker = await output.read();
    expect(new TextDecoder().decode(marker.value)).toBe("1");
  } finally {
    output.releaseLock();
  }
}

function observeWaiter<T>(queue: string, start: () => Promise<T>) {
  const observed = Promise.withResolvers<FSWatcher>();
  const realWatch = fs.watch;
  const watchSpy = spyOn(fs, "watch").mockImplementation(
    (...args: unknown[]) => {
      const watcher = Reflect.apply(realWatch, fs, args) as FSWatcher;
      if (args[0] === queue) observed.resolve(watcher);
      return watcher;
    },
  );
  const result = start();
  const published = Promise.race([
    observed.promise,
    result.then(() => {
      throw new Error("unexpected admission");
    }),
  ]).finally(() => watchSpy.mockRestore());
  return { result, published };
}

test("checkout admission preserves published order across Bun processes and removes a cancelled waiter", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  const options = { deadline: Date.now() + 10_000 };
  const owner = withCheckoutAdmission(checkout, options, async () => {
    entered.resolve();
    await release.promise;
    await appendFile(checkout + ".order", "owner\n");
  });
  const children: ReturnType<typeof contender>[] = [];
  let cancelled: Promise<unknown> | undefined;
  try {
    await Promise.race([owner, entered.promise]);
    const queue = checkout + ".admission";
    const first = contender(checkout, "first");
    children.push(first);
    await expectPublished(first);
    expect(await readdir(queue)).toHaveLength(2);

    const pending = observeWaiter(queue, () =>
      withCheckoutAdmission(
        checkout,
        { ...options, signal: controller.signal },
        async () => "entered unexpectedly",
      ),
    );
    cancelled = pending.result.catch((error: unknown) => error);
    await pending.published;
    expect(await readdir(queue)).toHaveLength(3);

    const second = contender(checkout, "second");
    children.push(second);
    await expectPublished(second);
    expect(await readdir(queue)).toHaveLength(4);
    controller.abort();
    expect(await cancelled).toMatchObject({ code: "lock_aborted" });
    expect(await readdir(queue)).toHaveLength(3);
    expect(
      await withCheckoutAdmission(
        path.join(directory, "other"),
        options,
        async () => "independent",
      ),
    ).toBe("independent");

    release.resolve();
    await owner;
    for (const child of children) {
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited, stderr).toBe(0);
    }
    expect(await Bun.file(checkout + ".order").text()).toBe(
      "owner\nfirst\nsecond\n",
    );
    expect(await readdir(checkout + ".admission")).toEqual([]);
  } finally {
    controller.abort();
    release.resolve();
    await owner.catch(() => undefined);
    await cancelled;
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkout admission reaps a ticket left by a dead process", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const script = `
    import { withCheckoutAdmission } from ${JSON.stringify(admissionUrl)};
    await withCheckoutAdmission(${JSON.stringify(checkout)}, { deadline: Date.now() + 10000 },
      async () => {
        console.log("entered");
        await new Response(Bun.stdin.stream()).text();
      });
  `;
  const child = Bun.spawn([process.execPath, "--eval", script], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = child.stdout.getReader();
  try {
    const first = await output.read();
    expect(new TextDecoder().decode(first.value).trim()).toBe("entered");
    expect(await readdir(checkout + ".admission")).toHaveLength(1);
    child.kill("SIGKILL");
    await child.exited;
    expect(
      await withCheckoutAdmission(
        checkout,
        { deadline: Date.now() + 10_000 },
        async () => "recovered",
      ),
    ).toBe("recovered");
    expect(await readdir(checkout + ".admission")).toEqual([]);
  } finally {
    output.releaseLock();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkout admission rejects exhausted, untrusted, and over-capacity queues", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const queue = checkout + ".admission";
  const run = async () => {
    throw new Error("unexpected admission");
  };
  const deadline = Date.now() + 10_000;
  try {
    await expect(
      withCheckoutAdmission(checkout, { deadline: Date.now() }, run),
    ).rejects.toMatchObject({ code: "lock_deadline" });
    await expect(
      withCheckoutAdmission(
        checkout,
        { deadline, signal: AbortSignal.abort() },
        run,
      ),
    ).rejects.toMatchObject({ code: "lock_aborted" });
    await writeFile(queue, "not a private directory");
    await expect(
      withCheckoutAdmission(checkout, { deadline }, run),
    ).rejects.toThrow("Checkout admission directory must be private");
    await unlink(queue);
    await mkdir(queue, { mode: 0o700 });
    const invalid = path.join(queue, "foreign-ticket");
    await writeFile(invalid, "");
    await expect(
      withCheckoutAdmission(checkout, { deadline }, run),
    ).rejects.toThrow("Invalid checkout admission ticket");
    await unlink(invalid);

    const names = Array.from({ length: 256 }, (_, index) =>
      [
        String(index + 1).padStart(12, "0"),
        process.pid,
        deadline,
        randomUUID(),
      ].join("-"),
    );
    await Promise.all(
      names.map((name) => writeFile(path.join(queue, name), "")),
    );
    await expect(
      withCheckoutAdmission(checkout, { deadline, tryOnly: true }, run),
    ).rejects.toMatchObject({ code: "lock_busy" });
    await expect(
      withCheckoutAdmission(checkout, { deadline }, run),
    ).rejects.toMatchObject({ code: "lock_queue_full" });
    expect(await readdir(queue)).toHaveLength(256);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkout admission fences a removed waiter and makes explicit release idempotent", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const queue = checkout + ".admission";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const options = { deadline: Date.now() + 10_000 };
  const owner = withCheckoutAdmission(
    checkout,
    options,
    async (releaseTicket) => {
      entered.resolve();
      await release.promise;
      await releaseTicket();
      await releaseTicket();
    },
  );
  let waiter: Promise<unknown> | undefined;
  try {
    await Promise.race([owner, entered.promise]);
    const pending = observeWaiter(queue, () =>
      withCheckoutAdmission(checkout, options, async () => {
        throw new Error("unexpected admission");
      }),
    );
    waiter = pending.result.catch((error: unknown) => error);
    await pending.published;
    const names = (await readdir(queue)).sort();
    expect(names).toHaveLength(2);
    await unlink(path.join(queue, names[1]!));
    release.resolve();
    await owner;
    expect(await waiter).toMatchObject({ code: "lock_fenced" });
    expect(await readdir(queue)).toEqual([]);
  } finally {
    release.resolve();
    await owner.catch(() => undefined);
    await waiter;
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkout admission continues after watcher loss and an expired predecessor", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const queue = checkout + ".admission";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const options = { deadline: Date.now() + 10_000 };
  const owner = withCheckoutAdmission(checkout, options, async () => {
    entered.resolve();
    await release.promise;
  });
  let waiter: Promise<string> | undefined;
  try {
    await Promise.race([owner, entered.promise]);
    const fakePredecessor = `000000000002-${process.pid}-${options.deadline}-${randomUUID()}`;
    await writeFile(path.join(queue, fakePredecessor), "");
    const clock = spyOn(Date, "now");
    try {
      const pending = observeWaiter(queue, () =>
        withCheckoutAdmission(
          checkout,
          { deadline: options.deadline + 1_000 },
          async () => "entered",
        ),
      );
      waiter = pending.result;
      const watcher = await pending.published;
      release.resolve();
      await owner;
      clock.mockReturnValue(options.deadline);
      watcher.emit("error", new Error("watcher was invalidated"));
      expect(await waiter).toBe("entered");
    } finally {
      clock.mockRestore();
    }
    expect(await readdir(queue)).toEqual([]);
  } finally {
    release.resolve();
    await owner.catch(() => undefined);
    await waiter?.catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkout admission reports ticket cleanup failure without reversing a completed operation", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const queue = checkout + ".admission";
  try {
    const value = await withCheckoutAdmission(
      checkout,
      { deadline: Date.now() + 10_000 },
      async () => {
        const [ticket] = await readdir(queue);
        const ticketPath = path.join(queue, ticket!);
        await unlink(ticketPath);
        await mkdir(ticketPath);
        return "completed";
      },
    );
    expect(value).toBe("completed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reaping an expired ticket cannot preempt its transaction guard", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "checkout-admission-"));
  const checkout = path.join(directory, "checkout");
  const guard = await acquireTransactionLock(checkout);
  const queue = checkout + ".admission";
  try {
    await mkdir(queue, { mode: 0o700 });
    const expiredTicket = `000000000001-${process.pid}-1-${randomUUID()}`;
    await Bun.write(path.join(queue, expiredTicket), "");
    await expect(
      withCheckoutAdmission(
        checkout,
        { deadline: Date.now() + 10_000 },
        async () => {
          const contender = await acquireTransactionLock(checkout, {
            tryOnly: true,
          });
          contender.release();
        },
      ),
    ).rejects.toMatchObject({ code: "lock_busy" });
    guard.fence();
    expect(await readdir(queue)).toEqual([]);
  } finally {
    guard.release();
    await rm(directory, { recursive: true, force: true });
  }
});
