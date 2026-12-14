import { afterEach, expect, test } from "bun:test";

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";

import {
  approvalDiagnostics,
  authorizeRequestedDecision,
  clearSessionApprovals,
  InputRequiredSignal,
  receiptServerId,
  recordApprovalTransportFailure,
  runApprovalProbe,
  setReceiptServerId,
  supportsApprovalForm,
  withApprovalContext,
} from "../../src/runtime/approval";
import { codexApprovalMetadata } from "../../src/runtime/hosts/codex";
import registerDiagnosticTools from "../../src/tools/diagnostics";
import { createMockTime } from "../support/mock-time";

afterEach(() => clearSessionApprovals());

const decision = {
  canonicalPath: "/private/repository/secret",
  operation: "write" as const,
  policy: "request" as const,
  source: "project" as const,
  reason: "private policy /private/repository/secret",
  ruleId: "path-rule",
  specificity: 1,
  symlinks: false,
};

function server(name = "generic-agent", elicitation: unknown = { form: {} }) {
  return {
    server: {
      getClientCapabilities: () =>
        elicitation === undefined ? {} : { elicitation },
      getClientVersion: () => ({ name, version: "1" }),
    },
  } as unknown as McpServer;
}

function context(sessionId = "same", inputResponses?: unknown) {
  return { sessionId, mcpReq: { inputResponses } } as ServerContext;
}

function authorize(
  instance: McpServer,
  ctx = context(),
  selected = decision,
  generation = 1,
) {
  return withApprovalContext(
    { server: instance, context: ctx, tool: "file_write" },
    async () => authorizeRequestedDecision(selected, generation),
  );
}

async function challenge(
  instance: McpServer,
  ctx = context(),
  selected = decision,
  generation = 1,
) {
  try {
    await authorize(instance, ctx, selected, generation);
    throw new Error("expected approval challenge");
  } catch (error) {
    expect(error).toBeInstanceOf(InputRequiredSignal);
    const result = (error as InputRequiredSignal).result;
    return { key: Object.keys(result.inputRequests!)[0]!, result };
  }
}

test("form capability checks retain legacy declarations and reject URL-only or malformed forms", () => {
  expect(supportsApprovalForm({ elicitation: {} })).toBeTrue();
  expect(supportsApprovalForm({ elicitation: { form: {} } })).toBeTrue();
  for (const capabilities of [
    undefined,
    {},
    { elicitation: { url: {} } },
    { elicitation: false },
    { elicitation: { form: null } },
    { elicitation: { form: [] } },
  ])
    expect(supportsApprovalForm(capabilities)).toBeFalse();
});

test("Codex metadata remains isolated from other hosts", async () => {
  for (const name of ["claude", "claude-desktop", "grok", "generic-agent"]) {
    expect(codexApprovalMetadata({ name })).toBeUndefined();
    const pending = await challenge(server(name));
    expect(JSON.stringify(pending.result)).not.toContain("codex_approval_kind");
  }
  for (const name of ["codex", "codex-cli", "Codex Desktop", "openai-codex"]) {
    expect(codexApprovalMetadata({ name })).toMatchObject({
      codex_approval_kind: "mcp_tool_call",
    });
  }
  const pending = await challenge(server("codex-cli"));
  expect(JSON.stringify(pending.result)).toContain("codex_approval_kind");
});

test("decline, explicit denial, cancellation and malformed responses remain distinct and sanitized", async () => {
  for (const [response, outcome, code, retryable] of [
    [{ action: "decline" }, "declined", "approval_denied", false],
    [
      { action: "accept", content: { decision: "deny" } },
      "denied",
      "approval_denied",
      false,
    ],
    [{ action: "cancel" }, "cancelled", "approval_cancelled", true],
    [
      { action: "accept", content: { decision: "invalid" } },
      "malformed",
      "approval_response_invalid",
      true,
    ],
  ] as const) {
    const instance = server();
    const pending = await challenge(instance);
    let failure: unknown;
    try {
      await authorize(instance, context("same", { [pending.key]: response }));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code,
      retryable,
      details: {
        outcome,
        actor: "unknown",
        source: "project",
        policy: "request",
      },
    });
    expect(String(failure)).not.toContain("User denied");
    expect(JSON.stringify(failure)).not.toContain("/private/repository");
    expect(approvalDiagnostics(instance, context())).toMatchObject({
      pendingCount: 0,
      sessionGrantPresent: false,
      lastOutcome: { outcome },
    });
    const fresh = await challenge(instance);
    expect(fresh.key).not.toBe(pending.key);
  }
});

test("approval response shape diagnostics never disclose unsupported host values", async () => {
  for (const [response, shape] of [
    [
      null,
      {
        action: "missing",
        content: "missing",
        decision: "missing",
        issue: "unsupported_action",
      },
    ],
    [
      { action: "private-host-action" },
      { action: "unsupported", issue: "unsupported_action" },
    ],
    [
      { action: "private-host-action", content: { decision: "allow_session" } },
      {
        action: "unsupported",
        contentPresent: true,
        content: "object",
        decisionPresent: true,
        decision: "string",
        issue: "unsupported_action",
      },
    ],
    [{ action: "accept" }, { content: "missing", issue: "missing_content" }],
    [
      { action: "accept", content: null },
      {
        contentPresent: true,
        content: "null",
        decisionPresent: false,
        issue: "invalid_content",
      },
    ],
    [
      { action: "accept", content: [] },
      {
        contentPresent: true,
        content: "array",
        decisionPresent: false,
        issue: "invalid_content",
      },
    ],
    ...[
      ["private-content", "string"],
      [123, "number"],
      [false, "boolean"],
      [Symbol("private-content"), "other"],
    ].map(
      ([content, type]) =>
        [
          { action: "accept", content },
          {
            contentPresent: true,
            content: type,
            decisionPresent: false,
            decision: "missing",
            issue: "invalid_content",
          },
        ] as const,
    ),
    ...[
      [null, "null"],
      [[], "array"],
      [{ secret: "private-content" }, "object"],
      [false, "boolean"],
      [Symbol("private-content"), "other"],
    ].map(
      ([value, type]) =>
        [
          { action: "accept", content: { decision: value } },
          {
            contentPresent: true,
            content: "object",
            decisionPresent: true,
            decision: type,
            issue: "unsupported_decision",
          },
        ] as const,
    ),
    [
      { action: "accept", content: {} },
      { decision: "missing", issue: "missing_decision" },
    ],
    [
      { action: "accept", content: { decision: 123 } },
      {
        decisionPresent: true,
        decision: "number",
        issue: "unsupported_decision",
      },
    ],
    [
      {
        action: "accept",
        content: {
          decision: "private-host-value",
          secret: "private-form-content",
        },
      },
      { decision: "string", issue: "unsupported_decision" },
    ],
  ] as const) {
    const instance = server();
    const pending = await challenge(instance);
    await expect(
      authorize(instance, context("same", { [pending.key]: response })),
    ).rejects.toMatchObject({
      code: "approval_response_invalid",
      details: { responseShape: shape },
    });
    const diagnostic = approvalDiagnostics(instance, context());
    expect(diagnostic).toMatchObject({
      sessionGrantPresent: false,
      lastOutcome: { responseShape: shape, outcome: "malformed" },
    });
    expect(JSON.stringify(diagnostic)).not.toContain("private-");
    expect(JSON.stringify(diagnostic)).not.toContain(pending.key);
  }
});

test("session grants reject replay across server, session, generation and expired challenges", async () => {
  const instance = server();
  const pending = await challenge(instance);
  const accept = {
    [pending.key]: { action: "accept", content: { decision: "allow_session" } },
  };
  await expect(
    authorize(instance, context("other", accept)),
  ).rejects.toBeInstanceOf(InputRequiredSignal);
  await expect(
    authorize(server(), context("same", accept)),
  ).rejects.toBeInstanceOf(InputRequiredSignal);
  expect(await authorize(instance, context("same", accept))).toBeTrue();
  expect(await authorize(instance)).toBeTrue();
  expect(
    approvalDiagnostics(instance, context(), 1).sessionGrantPresent,
  ).toBeTrue();
  expect(
    approvalDiagnostics(instance, context(), 2).sessionGrantPresent,
  ).toBeFalse();
  expect(
    approvalDiagnostics(instance, context()).sessionGrantPresent,
  ).toBeFalse();
  await expect(
    authorize(instance, context(), decision, 2),
  ).rejects.toBeInstanceOf(InputRequiredSignal);
  clearSessionApprovals("same", instance);
  await expect(
    authorize(instance, context("same", accept)),
  ).rejects.toBeInstanceOf(InputRequiredSignal);
});

test("shared receipt identity does not share approval identity across servers", async () => {
  const first = server();
  const second = server();
  const sharedReceiptId = "shared-receipt-identity";
  setReceiptServerId(first, sharedReceiptId);
  setReceiptServerId(second, sharedReceiptId);
  expect(receiptServerId(first)).toBe(sharedReceiptId);
  expect(receiptServerId(second)).toBe(sharedReceiptId);

  const pending = await challenge(second);
  expect(
    await authorize(
      second,
      context("same", {
        [pending.key]: {
          action: "accept",
          content: { decision: "allow_session" },
        },
      }),
    ),
  ).toBeTrue();

  // Closing the first per-request server clears only its own approvals.
  clearSessionApprovals(undefined, first);
  expect(await authorize(second)).toBeTrue();
  expect(
    approvalDiagnostics(second, context(), 1).sessionGrantPresent,
  ).toBeTrue();
  await expect(
    authorize(
      first,
      context("same", {
        [pending.key]: {
          action: "accept",
          content: { decision: "allow_session" },
        },
      }),
    ),
  ).rejects.toBeInstanceOf(InputRequiredSignal);
});

test("one timeout cannot clear another session's identical prompt", async () => {
  const instance = server();
  const first = await challenge(instance, context("first"));
  const second = await challenge(instance, context("second"));
  recordApprovalTransportFailure(
    instance,
    first.key,
    Object.assign(new Error("timeout"), { name: "TimeoutError" }),
  );
  expect(approvalDiagnostics(instance, context("first"))).toMatchObject({
    pendingCount: 0,
    lastOutcome: { outcome: "timeout" },
  });
  expect(approvalDiagnostics(instance, context("second"))).toMatchObject({
    pendingCount: 1,
    lastOutcome: null,
  });
  expect(
    await authorize(
      instance,
      context("second", {
        [second.key]: {
          action: "accept",
          content: { decision: "allow_session" },
        },
      }),
    ),
  ).toBeTrue();
});

test("an expired native challenge cannot replay acceptance", async () => {
  const time = createMockTime();
  const instance = server();
  const pending = await challenge(instance);
  await time.advanceBy(300_001);
  try {
    expect(approvalDiagnostics(instance, context())).toMatchObject({
      pendingCount: 0,
      lastOutcome: { outcome: "timeout" },
    });
    await expect(
      authorize(
        instance,
        context("same", {
          [pending.key]: {
            action: "accept",
            content: { decision: "allow_session" },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(InputRequiredSignal);
  } finally {
    time.dispose();
  }
});

test("probe acceptance never creates a grant and each subsequent probe requires fresh input", async () => {
  const instance = server();
  const invoke = (ctx: ServerContext) =>
    withApprovalContext(
      { server: instance, context: ctx, tool: "approval_probe" },
      async () => runApprovalProbe(),
    );
  let responseKey = "";
  try {
    await invoke(context());
  } catch (error) {
    expect(error).toBeInstanceOf(InputRequiredSignal);
    responseKey = Object.keys(
      (error as InputRequiredSignal).result.inputRequests!,
    )[0]!;
  }
  expect(
    await invoke(
      context("same", {
        [responseKey]: {
          action: "accept",
          content: { decision: "allow_once" },
        },
      }),
    ),
  ).toEqual({ outcome: "accepted" });
  expect(
    approvalDiagnostics(instance, context()).sessionGrantPresent,
  ).toBeFalse();
  await expect(invoke(context())).rejects.toBeInstanceOf(InputRequiredSignal);
  clearSessionApprovals(undefined, instance);
  expect(approvalDiagnostics(instance, context())).toMatchObject({
    pendingCount: 0,
    sessionGrantPresent: false,
    lastOutcome: null,
  });
});

test("slow registry checks cannot consume a resumed probe challenge", async () => {
  const time = createMockTime();
  const instance = server("codex-cli");
  const handlers = new Map<
    string,
    (args: object, ctx: ServerContext) => Promise<any>
  >();
  instance.registerTool = ((name: string, _schema: unknown, handler: any) => {
    handlers.set(name, handler);
  }) as typeof instance.registerTool;
  const releases: Array<() => void> = [];
  registerDiagnosticTools(instance, {
    fetch: (async () =>
      new Promise<Response>((resolve) => {
        releases.push(() => resolve(Response.json({ version: "0.0.1" })));
      })) as unknown as typeof fetch,
  });
  const handler = handlers.get("approval_probe")!;
  const first = await handler({}, context());
  const key = Object.keys(first.inputRequests)[0]!;
  const resumed = handler(
    {},
    context("same", {
      [key]: { action: "accept", content: { decision: "allow_once" } },
    }),
  );
  expect(approvalDiagnostics(instance, context())).toMatchObject({
    pendingCount: 0,
    sessionGrantPresent: false,
    lastOutcome: {
      outcome: "accepted",
      responseShape: expect.objectContaining({ action: "accept", issue: null }),
    },
  });
  await time.advanceBy(6000);
  try {
    for (const resolve of releases) resolve();
    expect(await resumed).toMatchObject({
      structuredContent: { data: { outcome: "accepted" } },
    });
  } finally {
    time.dispose();
    for (const resolve of releases) resolve();
  }
});

test("probe challenge limits remain retryable errors and cleanup restores a fresh no-grant probe", async () => {
  const instance = server();
  for (let index = 0; index < 64; index++) {
    await challenge(instance, context(), {
      ...decision,
      canonicalPath: decision.canonicalPath + index,
    });
  }
  const invoke = (ctx = context()) =>
    withApprovalContext(
      { server: instance, context: ctx, tool: "approval_probe" },
      async () => runApprovalProbe(),
    );
  await expect(invoke()).rejects.toMatchObject({
    code: "approval_challenge_limit",
    retryable: true,
  });
  expect(approvalDiagnostics(instance, context())).toMatchObject({
    pendingCount: 64,
    sessionGrantPresent: false,
    lastOutcome: null,
  });
  clearSessionApprovals("same", instance);
  let key = "";
  try {
    await invoke();
  } catch (error) {
    expect(error).toBeInstanceOf(InputRequiredSignal);
    key = Object.keys((error as InputRequiredSignal).result.inputRequests!)[0]!;
  }
  expect(key).not.toBe("");
  expect(
    await invoke(
      context("same", {
        [key]: { action: "accept", content: { decision: "allow_once" } },
      }),
    ),
  ).toEqual({ outcome: "accepted" });
  expect(approvalDiagnostics(instance, context())).toMatchObject({
    pendingCount: 0,
    sessionGrantPresent: false,
    lastOutcome: { outcome: "accepted" },
  });
  const unsupported = server("grok", { url: {} });
  expect(
    await withApprovalContext(
      { server: unsupported, context: context(), tool: "approval_probe" },
      async () => runApprovalProbe(),
    ),
  ).toEqual({ outcome: "unsupported" });
});

test("custom rule IDs retain ordinary path approval semantics and generation revocation", async () => {
  const time = createMockTime();
  for (const ruleId of ["filesystem:custom-policy", "diagnostic-probe"]) {
    const instance = server("codex-cli");
    const selected = { ...decision, ruleId };
    const pending = await challenge(instance, context(), selected);
    const request = pending.result.inputRequests![pending.key] as unknown as {
      params: { _meta: Record<string, unknown> };
    };
    expect(request.params._meta).toMatchObject({
      persist: ["session", "always"],
      "io.ast-mcp/probe": false,
    });
    await time.advanceBy(6000);
    expect(
      await withApprovalContext(
        {
          server: instance,
          context: context("same", {
            [pending.key]: {
              action: "accept",
              content: { decision: "allow_once" },
            },
          }),
          tool: "file_write",
        },
        async () => [
          authorizeRequestedDecision(selected, 1),
          authorizeRequestedDecision(selected, 1),
        ],
      ),
    ).toEqual([true, true]);
    expect(approvalDiagnostics(instance, context())).toMatchObject({
      pendingCount: 0,
      sessionGrantPresent: false,
      lastOutcome: { outcome: "accepted", rule: "path" },
    });
    const sessionChallenge = await challenge(instance, context(), selected);
    expect(
      await authorize(
        instance,
        context("same", {
          [sessionChallenge.key]: {
            action: "accept",
            content: { decision: "allow_session" },
          },
        }),
        selected,
      ),
    ).toBeTrue();
    expect(await authorize(instance, context(), selected)).toBeTrue();
    await expect(
      authorize(instance, context(), selected, 2),
    ).rejects.toBeInstanceOf(InputRequiredSignal);
    await expect(
      withApprovalContext(
        {
          server: instance,
          context: context(),
          tool: "file_read",
        },
        async () => authorizeRequestedDecision(selected, 1),
      ),
    ).rejects.toBeInstanceOf(InputRequiredSignal);
    clearSessionApprovals("same", instance);
  }
  time.dispose();
});

test("transport rejection records its observed failure without attributing a malformed response", async () => {
  for (const [error, outcome] of [
    [
      Object.assign(new Error("socket closed /private/token=secret"), {
        code: "ECONNRESET",
      }),
      "transport_error",
    ],
    [
      Object.assign(new Error("caller aborted /private/token=secret"), {
        name: "AbortError",
      }),
      "cancelled",
    ],
    [
      Object.assign(new Error("deadline exceeded /private/token=secret"), {
        name: "TimeoutError",
      }),
      "timeout",
    ],
  ] as const) {
    const instance = server();
    const pending = await challenge(instance);
    const other = await challenge(instance, context("other"));
    recordApprovalTransportFailure(instance, pending.key, error);
    const diagnostics = approvalDiagnostics(instance, context());
    expect(diagnostics).toMatchObject({
      pendingCount: 0,
      sessionGrantPresent: false,
      lastOutcome: { outcome, actor: "unknown" },
    });
    expect(JSON.stringify(diagnostics)).not.toContain("private");
    expect(JSON.stringify(diagnostics)).not.toContain("secret");
    expect(approvalDiagnostics(instance, context("other"))).toMatchObject({
      pendingCount: 1,
      sessionGrantPresent: false,
      lastOutcome: null,
    });
    const fresh = await challenge(instance);
    expect(fresh.key).not.toBe(pending.key);
    expect(fresh.key).not.toBe(other.key);
    clearSessionApprovals(undefined, instance);
    expect(approvalDiagnostics(instance, context()).pendingCount).toBe(0);
  }
});
