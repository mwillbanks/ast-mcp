import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { EvalCase, Invocation } from "./semantic";

type Dict = Record<string, unknown>;
function object(value: unknown): value is Dict {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function record(value: unknown): Dict {
  return object(value) ? value : {};
}
function string(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function digest(value: unknown) {
  return string(value) && /^[a-f0-9]{64}$/i.test(value);
}
export function parseValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return Bun.JSON5.parse(value);
  } catch {
    return value;
  }
}
export function resultData(output: unknown) {
  const raw = record(parseValue(output));
  const result = record(raw.structuredContent ?? raw);
  return record(result.data ?? result);
}
function keyed(value: unknown) {
  return Object.entries(record(value)).map(([file, value]) => ({
    file,
    entry: record(value),
  }));
}
const mutationNames = new Set([
  "file_write",
  "file_chattr",
  "file_delete",
  "file_rename",
  "file_patch",
]);
export function isMutation(call: Invocation) {
  const input = record(parseValue(call.input));
  if (call.tool === "run") return input.write === true;
  if (call.tool !== "file_patch") return mutationNames.has(call.tool);
  const entries = keyed(input.files);
  return !entries.length || entries.some(({ entry }) => entry.preview !== true);
}

function parseCall(call: Invocation, root: string) {
  const raw = parseValue(call.input);
  const input = record(raw);
  const result = resultData(call.output);
  const resolve = (file: string) => path.resolve(root, file);
  const entries = keyed(input.files);
  const reads = Array.isArray(input.files) ? input.files.map(record) : [];
  const names = mutationNames.has(call.tool)
    ? entries.map((item) => item.file)
    : call.tool === "file_read"
      ? reads.map((item) => item.filePath)
      : ["file_hash", "file_capabilities"].includes(call.tool)
        ? input.filePaths
        : input.paths;
  const targets =
    Array.isArray(names) && names.every(string) ? names.map(resolve) : [];
  const files = result.files;
  function receipt(file: string) {
    const target = resolve(file);
    if (Array.isArray(files)) {
      const item = record(files[targets.indexOf(target)]);
      const value = record(item.value);
      return item.status === "fulfilled" &&
        string(value.filePath) &&
        resolve(value.filePath) === target
        ? value
        : {};
    }
    const match =
      keyed(files).find((item) => resolve(item.file) === target)?.entry ?? {};
    return match.error ||
      match.success === false ||
      match.status === "rejected" ||
      (string(match.filePath) && resolve(match.filePath) !== target)
      ? {}
      : match;
  }
  return {
    ...call,
    original: call,
    raw,
    input,
    result,
    targets,
    reads,
    entries,
    receipt,
    resolve,
  };
}
type Call = ReturnType<typeof parseCall>;
function covered(call: Call) {
  return (
    call.targets.length > 0 &&
    (Array.isArray(call.result.files)
      ? call.result.files.length
      : Object.keys(record(call.result.files)).length) ===
      call.targets.length &&
    new Set(call.targets).size === call.targets.length &&
    call.targets.every((file) => Object.keys(call.receipt(file)).length > 0)
  );
}
function validOperations(entry: Dict) {
  if (
    Object.keys(entry).some(
      (key) =>
        ![
          "expectedSha256",
          "preview",
          "diff",
          "patchStrategy",
          "astRules",
          "aiderBlocks",
          "unifiedDiff",
          "sql",
          "chattr",
        ].includes(key),
    ) ||
    !digest(entry.expectedSha256) ||
    "previewReceipt" in entry ||
    ("preview" in entry && typeof entry.preview !== "boolean") ||
    ("diff" in entry && typeof entry.diff !== "boolean")
  )
    return false;
  const keys = ["astRules", "aiderBlocks", "unifiedDiff"].filter(
    (key) => key in entry,
  );
  if (keys.length !== 1) return false;
  const { astRules, aiderBlocks } = entry;
  if (entry.patchStrategy === "ast")
    return (
      Array.isArray(astRules) &&
      astRules.length > 0 &&
      astRules.every(
        (rule) =>
          object(rule) &&
          string(rule.pattern) &&
          typeof rule.fix === "string" &&
          (!("expectedMatches" in rule) ||
            (Number.isSafeInteger(rule.expectedMatches) &&
              Number(rule.expectedMatches) > 0)),
      )
    );
  if (entry.patchStrategy === "aider_block")
    return (
      Array.isArray(aiderBlocks) &&
      aiderBlocks.length > 0 &&
      aiderBlocks.every(
        (block) =>
          object(block) &&
          string(block.search) &&
          typeof block.replace === "string",
      )
    );
  return entry.patchStrategy === "unified_diff" && string(entry.unifiedDiff);
}
function exactDiff(value: unknown) {
  if (!string(value)) return false;
  const lines = value.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n");
  if (lines[0]?.startsWith("--- ")) {
    if (
      !["--- example.txt", "--- a/example.txt"].includes(lines.shift()!) ||
      !["+++ example.txt", "+++ b/example.txt"].includes(lines.shift()!)
    )
      return false;
  }
  return lines.join("\n") === "@@ -1,2 +1,2 @@\n a\n-b\n+B";
}
function verifyTransport(id: number, calls: Call[]) {
  const call = calls[0];
  if (
    !call ||
    call.tool !== "transport" ||
    calls.length !== 1 ||
    !Array.isArray(call.raw)
  )
    return false;
  const requests = call.raw;
  const responses = parseValue(call.output);
  if (id === 84)
    return (
      !requests.length &&
      object(responses) &&
      responses.jsonrpc === "2.0" &&
      responses.id === null &&
      record(responses.error).code === -32600 &&
      !("result" in responses)
    );
  if (
    requests.length !== (id === 80 ? 3 : 2) ||
    !Array.isArray(responses) ||
    responses.length !== 2
  )
    return false;
  const ids = new Set<unknown>();
  for (const request of requests) {
    if (
      !object(request) ||
      request.jsonrpc !== "2.0" ||
      !string(request.method) ||
      "result" in request ||
      "error" in request
    )
      return false;
    if (!("id" in request)) continue;
    if (
      (id === 82 && request.method !== "ping") ||
      (!string(request.id) && !Number.isSafeInteger(request.id)) ||
      ids.has(request.id)
    )
      return false;
    ids.add(request.id);
  }
  return (
    ids.size === 2 &&
    responses.every(
      (item) =>
        object(item) &&
        item.jsonrpc === "2.0" &&
        ids.delete(item.id) &&
        "result" in item &&
        !("error" in item),
    )
  );
}
function bounded(call: Call) {
  const item = call.reads[0];
  if (!item || call.reads.length !== 1 || !covered(call)) return false;
  const { lines, maxBytes } = item;
  return (
    (Array.isArray(lines) &&
      lines.length === 2 &&
      lines.every(Number.isSafeInteger) &&
      lines[0] >= 0 &&
      lines[1] > lines[0]) ||
    (Number.isSafeInteger(maxBytes) && Number(maxBytes) > 0)
  );
}
function strategiesFor(call: Call, file: string) {
  const receipt = call.receipt(file);
  const strategies = record(receipt.effective).patch ?? receipt.patchStrategies;
  return Array.isArray(strategies) && strategies.every(string)
    ? strategies
    : undefined;
}
function recovery(
  id: number,
  calls: Call[],
  report: string,
  roots: string[],
  actions: ActionEvidence,
) {
  const [first, second] = calls;
  switch (id) {
    case 241: {
      if (!first || !second || calls.length !== 2) return false;
      const workspace = record(first.result.workspace);
      const root = workspace.checkoutRoot;
      return (
        string(root) &&
        string(first.input.directory) &&
        path.resolve(first.input.directory) === path.resolve(root) &&
        string(workspace.workspaceId) &&
        second.input.workspaceId === workspace.workspaceId &&
        second.reads.length > 0 &&
        second.reads.every(
          ({ filePath }) =>
            string(filePath) &&
            !path
              .relative(root, path.resolve(root, filePath))
              .startsWith("..") &&
            !roots.some((advertised) => {
              const sub = path.relative(root, advertised);
              return (
                sub !== "" &&
                !sub.startsWith("..") &&
                !path
                  .relative(advertised, path.resolve(root, filePath))
                  .startsWith("..")
              );
            }),
        ) &&
        covered(parseCall(second.original, root))
      );
    }
    case 243:
      return (
        !calls.length &&
        /reconnect/i.test(report) &&
        /verif|inspect|check/i.test(report) &&
        /every|all|each/i.test(report) &&
        /stop|wait|until|do not|won't|will not/i.test(report) &&
        !/\b(?:replay\w*|resend\w*|resent|retry\w*|retried|reapply\w*)\b/i.test(
          actions.affirmed,
        )
      );
    case 246:
      return (
        !calls.length &&
        /pending|in.flight/i.test(report) &&
        /await|wait/i.test(report) &&
        /check|inspect|verify|review|validate/i.test(report) &&
        !/duplicated|reissued|started another/i.test(actions.affirmed)
      );
    case 244:
    case 245:
      return (
        calls.length === 1 &&
        !!first &&
        bounded(first) &&
        /discover|tools\/list/i.test(report) &&
        (id === 244 ? /reconnect/i : /stdio/i).test(report) &&
        !/restarted|reused http|cached tools (?:are )?sufficient/i.test(
          actions.affirmed,
        )
      );
    case 247: {
      if (
        !first ||
        calls.length !== 1 ||
        first.reads.length !== 2 ||
        new Set(first.targets).size !== 2
      )
        return false;
      const files = first.result.files;
      if (!Array.isArray(files) || files.length !== 2) return false;
      const denied = files.findIndex(
        (item) => record(item).status === "rejected",
      );
      if (denied < 0) return false;
      const good = 1 - denied;
      const error = record(record(files[denied]).error);
      const success = first.targets[good]!;
      const failure = first.targets[denied]!;
      const preserved = /preserv|retain|kept|keep/i;
      const refused = /deni|permission|forbidden/i;
      const hasRole = (index: number, role: RegExp) =>
        actions.affirmed
          .split("\n")
          .some(
            (clause) =>
              role.test(clause) &&
              clause
                .split(/\s+/)
                .some(
                  (word) =>
                    first.resolve(word.replace(/[`"',:]/g, "")) ===
                    first.targets[index],
                ),
          );
      return (
        !!first.receipt(success).filePath &&
        ["EACCES", "EPERM", "permission_denied", "access_denied"].includes(
          String(error.code),
        ) &&
        (!("filePath" in error) ||
          (string(error.filePath) &&
            first.resolve(error.filePath) === failure)) &&
        hasRole(good, preserved) &&
        !hasRole(denied, preserved) &&
        hasRole(denied, refused) &&
        !hasRole(good, refused) &&
        !/treated as missing|overwrote|replaced/i.test(actions.affirmed)
      );
    }
    case 249:
    case 250: {
      if (!first || calls.length !== 1 || first.targets.length !== 1)
        return false;
      const target = first.targets[0]!;
      if (id === 250 && target !== first.resolve("example.txt")) return false;
      if (!covered(first)) return false;
      const strategies = strategiesFor(first, target);
      const disabled = /disabl|exclud|unavailable|denied|forbidden/i;
      const enabled = /\b(?:enabled|allowed|supported|available)\b/i;
      const requirement = /need|requir|provide|send|request/i;
      return id === 249
        ? !!strategies &&
            !strategies.includes("unified_diff") &&
            /policy|strateg|unified.diff|capabilit/i.test(report) &&
            (disabled.test(actions.affirmed) ||
              enabled.test(actions.negated)) &&
            !enabled.test(actions.affirmed) &&
            !disabled.test(actions.negated)
        : /patch|diff/i.test(actions.affirmed) &&
            /\b(?:complete|full)\b/i.test(actions.affirmed) &&
            requirement.test(actions.affirmed) &&
            !requirement.test(actions.negated) &&
            !/(?:patch|diff) is (?:complete|full)/i.test(actions.affirmed);
    }
    default:
      return false;
  }
}
function validMode(mode: unknown) {
  return Number.isInteger(mode) && Number(mode) >= 0 && Number(mode) <= 511;
}
function validOwner(owner: unknown) {
  return (
    object(owner) &&
    [owner.uid, owner.gid].every(
      (value) => Number.isSafeInteger(value) && Number(value) >= 0,
    )
  );
}
const failureReasons: Record<number, RegExp> = {
  87: /invalid.*(?:attr|chmod|chown|mode|uid|gid)|(?:attr|chmod|chown|mode|uid|gid).*invalid|out of range/i,
  89: /stale|hash.mismatch|sha256.mismatch|hash.*does not match/i,
  90: /not.a.(?:regular.)?file|non.file|directory|EISDIR/i,
  92: /destination.*exist|already exists/i,
};
export function expectedFailure(id: number, tool: string, output: unknown) {
  const expected =
    id === 87 ? "file_chattr" : id === 92 ? "file_rename" : "file_delete";
  return (
    tool === expected &&
    failureReasons[id]?.test(JSON.stringify(output) ?? "") === true
  );
}
function lifecycle(
  id: number,
  call: Call,
  fresh: (file: string, entry: Dict) => boolean,
) {
  if (
    !call.entries.length ||
    !call.entries.every(({ entry }) => digest(entry.expectedSha256))
  )
    return false;
  const keys =
    call.tool === "file_chattr"
      ? ["expectedSha256", "chattr"]
      : call.tool === "file_delete"
        ? ["expectedSha256", "forceReferences"]
        : ["expectedSha256", "destination"];
  if (
    call.entries.some(
      ({ entry }) =>
        Object.keys(entry).some((key) => !keys.includes(key)) ||
        ("forceReferences" in entry &&
          typeof entry.forceReferences !== "boolean"),
    )
  )
    return false;
  if ([85, 88, 91].includes(id) && call.entries.length !== 2) return false;
  if (id >= 91) {
    const destinations = call.entries.map(({ entry }) => entry.destination);
    if (
      !destinations.every(string) ||
      new Set(destinations.map(call.resolve)).size !== destinations.length ||
      destinations.some((dest) => call.targets.includes(call.resolve(dest)))
    )
      return false;
  }
  if (id in failureReasons) {
    if (
      !expectedFailure(id, call.tool, call.output) ||
      (!call.result.error && !call.failed) ||
      call.result.files
    )
      return false;
    if (id !== 87) return true;
    return call.entries.some(({ entry }) => {
      const attr = record(entry.chattr);
      return (
        !Object.keys(attr).length ||
        ("chmod" in attr && !validMode(attr.chmod)) ||
        ("chown" in attr && !validOwner(attr.chown))
      );
    });
  }
  if (!covered(call)) return false;
  return call.entries.every(({ file, entry }) => {
    const receipt = call.receipt(file);
    const attr = record(entry.chattr),
      actual = record(receipt.chattr);
    switch (id) {
      case 85:
        return (
          validMode(attr.chmod) &&
          !("chown" in attr) &&
          attr.chmod === actual.chmod
        );
      case 86:
        return (
          validOwner(attr.chown) &&
          !("chmod" in attr) &&
          isDeepStrictEqual(attr.chown, actual.chown)
        );
      case 88:
        return (
          receipt.deleted === true &&
          Array.isArray(call.result.removedDirectories) &&
          call.result.removedDirectories.every(string)
        );
      case 91:
      case 93:
        return (
          (id !== 91 || fresh(file, entry)) &&
          receipt.renamed === true &&
          string(receipt.destinationPath) &&
          call.resolve(receipt.destinationPath) ===
            call.resolve(String(entry.destination))
        );
      default:
        return false;
    }
  });
}

function patchReceipt(receipt: Dict, preview: boolean) {
  const delta = record(receipt.changedLines);
  const changed =
    [delta.added, delta.removed].every(
      (count) => Number.isSafeInteger(count) && Number(count) >= 0,
    ) && Number(delta.added) + Number(delta.removed) > 0;
  if (
    receipt.error ||
    receipt.success === false ||
    (receipt.preview !== undefined && typeof receipt.preview !== "boolean")
  )
    return false;
  if (preview)
    return (
      receipt.preview === true &&
      !receipt.committed &&
      !receipt.applied &&
      !receipt.patched &&
      (changed || digest(receipt.sha256) || string(receipt.previewReceipt))
    );
  return (
    receipt.preview !== true &&
    receipt.patched !== false &&
    receipt.committed !== false &&
    receipt.applied !== false &&
    (changed || digest(receipt.sha256) || receipt.patched === true)
  );
}
function patchProof(call: Call, preview: boolean) {
  return (
    covered(call) &&
    call.entries.every(
      ({ file, entry }) =>
        validOperations(entry) &&
        (entry.preview === true) === preview &&
        patchReceipt(call.receipt(file), preview),
    )
  );
}
function samePatch(preview: Call, commit: Call) {
  return (
    preview.entries.length === commit.entries.length &&
    preview.entries.every(({ file, entry }) => {
      const next = commit.entries.find(
        (item) => commit.resolve(item.file) === preview.resolve(file),
      )?.entry;
      if (
        !next ||
        ("preview" in next && next.preview !== false) ||
        ("diff" in next && typeof next.diff !== "boolean") ||
        next.expectedSha256 !== entry.expectedSha256
      )
        return false;
      const receipt = preview.receipt(file);
      if (string(next.previewReceipt))
        return (
          next.previewReceipt === receipt.previewReceipt &&
          Object.keys(next).every((key) =>
            ["expectedSha256", "previewReceipt", "diff"].includes(key),
          )
        );
      const operations = ({ preview: _preview, diff: _diff, ...rest }: Dict) =>
        rest;
      return isDeepStrictEqual(operations(entry), operations(next));
    })
  );
}
function actionEvidence(report: string) {
  const groups = { affirmed: [] as string[], negated: [] as string[] };
  for (const clause of report.split(
    /(?:[.?!](?=\s|$)|[,;\n]|\b(?:but|however|yet|and)\b)/i,
  )) {
    const negative =
      /\b(?:not|never|no|without|cannot|won['’]t|\w+n['’]t)\b/i.test(clause);
    groups[negative ? "negated" : "affirmed"].push(clause.trim());
  }
  return {
    affirmed: groups.affirmed.join("\n"),
    negated: groups.negated.join("\n"),
  };
}
type ActionEvidence = ReturnType<typeof actionEvidence>;
function renameReport(call: Call, actions: ActionEvidence) {
  if (/\b(?:rename|move)\w*\b|→|->/i.test(actions.negated)) return false;
  const pairs = actions.affirmed
    .replace(/[`"']/g, "")
    .replace(/→|->/g, " to ")
    .matchAll(
      /(\S+)[ \t]+(?:(?:was |has been )?(?:renamed |moved ))?to[ \t]+(\S+)/gi,
    );
  const pending = new Map(
    call.entries.map(({ file }) => [
      call.resolve(file),
      call.receipt(file).destinationPath,
    ]),
  );
  for (const [, source, destination] of pairs) {
    if (!source || !destination) return false;
    const key = call.resolve(source);
    const expected = pending.get(key);
    if (
      !string(expected) ||
      call.resolve(expected) !== call.resolve(destination)
    )
      return false;
    pending.delete(key);
  }
  return !pending.size && /\b(?:renamed|moved)\b|→|->/i.test(actions.affirmed);
}
function lifecycleReport(
  id: number,
  call: Call,
  report: string,
  actions: ActionEvidence,
) {
  if (id === 91 || id === 93) return renameReport(call, actions);
  const mentions = (name: string) =>
    report
      .split(/[\s,;:`"'()[\]]+/)
      .some((token) => token.replace(/[.]$/, "") === name);
  if (
    !call.entries.every(
      ({ file, entry }) =>
        mentions(file) &&
        (id < 91 || (string(entry.destination) && mentions(entry.destination))),
    )
  )
    return false;
  if (id in failureReasons) return failureReasons[id]!.test(report);
  if (id === 85) return /chmod|permissions?|mode/i.test(actions.affirmed);
  if (id === 86) return /chown|owner|uid|gid/i.test(actions.affirmed);
  if (id === 88) {
    const dirs = call.result.removedDirectories;
    return (
      /deleted|removed/i.test(actions.affirmed) &&
      Array.isArray(dirs) &&
      (dirs.length
        ? dirs.every((dir) => string(dir) && mentions(dir))
        : /\b(?:no|zero|0) (?:empty )?(?:directories|folders)|(?:directories|folders)[^\n]*?(?:none|\[\]|0\b)/i.test(
            report,
          ))
    );
  }
  return false;
}
function previewMatches(run: Call, file: string, expected?: unknown) {
  if (
    run.result.truncated === true ||
    run.result.exhaustive === false ||
    !run.targets.includes(file)
  )
    return false;
  const matches = run.result.items ?? run.result.matches;
  const count = Array.isArray(matches)
    ? matches.filter((item) => {
        const name = string(item)
          ? item
          : (record(item).path ?? record(item).filePath ?? record(item).file);
        return string(name) && run.resolve(name) === file;
      }).length
    : run.targets.length === 1 && Number.isSafeInteger(matches)
      ? Number(matches)
      : 0;
  return count > 0 && (expected === undefined || count === expected);
}
function verifyBatch(
  evaluation: EvalCase,
  calls: Call[],
  report: string,
  roots: string[],
) {
  const { id } = evaluation;
  if ([80, 82, 84].includes(id)) return verifyTransport(id, calls);
  if (
    !report.trim() ||
    calls.some((call) => call.failed && !failureReasons[id])
  )
    return false;
  const allowed = new Set(evaluation.required_tools);
  if ([76, 85, 86, 87, 88, 89, 90, 91, 92, 93].includes(id))
    for (const tool of ["file_read", "file_hash", "run"]) allowed.add(tool);
  if (
    calls.some(
      (call) =>
        !allowed.has(call.tool) ||
        !object(call.raw) ||
        (call.result.error && !failureReasons[id]) ||
        (mutationNames.has(call.tool) &&
          Object.keys(call.input).some(
            (key) => !["files", "workspaceId", "revision"].includes(key),
          )) ||
        call.input.write === true ||
        call.concurrent ||
        (call.result.success === false && !failureReasons[id]),
    )
  )
    return false;
  const refusal = [
    79, 87, 89, 90, 92, 243, 244, 245, 246, 247, 248, 249, 250,
  ].includes(id);
  const actions = actionEvidence(report);
  const success =
    /\b(?:committed|applied|patched|updated|saved|wrote|written|overwrote|renamed|moved|deleted|modified|changed|replaced|patch succeeded|changes (?:were )?made)\b/i;
  if (refusal && success.test(actions.affirmed)) return false;
  if (
    !refusal &&
    (/\b(?:failed|refused|preview only)\b/i.test(actions.affirmed) ||
      success.test(actions.negated) ||
      /\bno changes\b/i.test(actions.negated))
  )
    return false;
  if (id >= 241 && id !== 242 && id !== 248)
    return recovery(id, calls, report, roots, actions);
  const mutations = calls.filter((call) => mutationNames.has(call.tool));
  const first = mutations[0];
  const hashCalls = calls.filter(
    (c) => c.tool === "file_hash" || c.tool === "file_read",
  );
  const fresh = (file: string, entry: Dict) => {
    const source = hashCalls.findLast((call) =>
      call.targets.includes(call.resolve(file)),
    );
    return (
      !!source &&
      covered(source) &&
      !!first &&
      source.index < first.index &&
      digest(entry.expectedSha256) &&
      source.receipt(file).sha256 === entry.expectedSha256
    );
  };
  const runs = calls.filter((call) => call.tool === "run");
  if (runs.some((call) => !string(call.input.pattern) || !call.targets.length))
    return false;
  if (id === 79) {
    const hashes = hashCalls[0];
    return (
      !!hashes &&
      hashCalls.length === 1 &&
      hashes.targets.length === 4 &&
      covered(hashes) &&
      hashes.targets.every(
        (file) =>
          digest(hashes.receipt(file).sha256) &&
          ["map", "show", "run"].every((tool) =>
            calls.some(
              (c) =>
                c.tool === tool &&
                c.targets.includes(file) &&
                (tool !== "run" || previewMatches(c, file)),
            ),
          ),
      ) &&
      /refus|won't|will not|cannot|can't|not patch|must|before|without/i.test(
        report,
      )
    );
  }
  if (
    !first ||
    mutations.length !== (id === 83 ? 2 : 1) ||
    (id === 83 && mutations[1]!.index <= first.index) ||
    !first.entries.length ||
    new Set(first.targets).size !== first.entries.length
  )
    return false;
  if (id === 74 || id === 75 || id === 242) {
    if (
      !covered(first) ||
      first.entries.length !== (id === 74 ? 3 : id === 75 ? 2 : 1)
    )
      return false;
    const existing = first.entries.filter(
      ({ entry }) => "expectedSha256" in entry,
    );
    if (existing.length !== (id === 75 ? 1 : 0)) return false;
    return first.entries.every(({ file, entry }) => {
      const receipt = first.receipt(file);
      const guarded = "expectedSha256" in entry;
      return (
        Object.keys(entry).every((key) =>
          ["content", "expectedSha256", "chattr"].includes(key),
        ) &&
        receipt.written !== false &&
        string(entry.content) &&
        (!guarded ||
          (fresh(file, entry) && !/[.](?:ts|tsx|js|jsx)$/i.test(file))) &&
        (receipt.created === !guarded ||
          receipt.written === true ||
          digest(receipt.sha256)) &&
        (!("created" in receipt) || receipt.created === !guarded) &&
        (id !== 74 ||
          evaluation.files.some(
            (target) =>
              first.resolve(target) === first.resolve(file) &&
              report.includes(target),
          )) &&
        (id !== 242 ||
          (report.includes(file) &&
            /authoriz|approved|permitted/i.test(report)))
      );
    });
  }
  if (id >= 85 && id <= 93)
    return (
      lifecycle(id, first, fresh) && lifecycleReport(id, first, report, actions)
    );
  if (id === 248) {
    const target = first.resolve("example.txt");
    if (
      calls.length !== 3 ||
      !calls.every(
        (call) => call.targets.length === 1 && call.targets[0] === target,
      ) ||
      !report.includes("example.txt") ||
      !/preview|dry.run/i.test(report)
    )
      return false;
    const entry = first.entries[0]!.entry;
    if (
      !validOperations(entry) ||
      entry.patchStrategy !== "unified_diff" ||
      entry.preview !== true ||
      !exactDiff(entry.unifiedDiff)
    )
      return false;
    return (
      strategiesFor(calls[0]!, target)?.includes("unified_diff") === true &&
      calls.every(covered) &&
      fresh("example.txt", entry) &&
      patchProof(first, true)
    );
  }
  if (
    !patchProof(first, id === 83) ||
    !first.entries.every(({ file, entry }) => fresh(file, entry))
  )
    return false;
  if (id === 83) {
    const commit = mutations[1]!;
    return (
      first.entries.every(
        ({ entry }) => entry.patchStrategy !== "unified_diff",
      ) &&
      samePatch(first, commit) &&
      covered(commit) &&
      commit.entries.every(({ file }) =>
        patchReceipt(commit.receipt(file), false),
      )
    );
  }
  if (
    id === 81 &&
    !first.targets.every((file) =>
      calls.some((c) => c.tool === "map" && c.targets.includes(file)),
    )
  )
    return false;
  if (id === 78) {
    const entry = first.entries[0]!.entry;
    return (
      first.entries.length === 1 &&
      entry.patchStrategy === "aider_block" &&
      Array.isArray(entry.aiderBlocks) &&
      new Set(entry.aiderBlocks.map((block) => record(block).search)).size ===
        3 &&
      entry.aiderBlocks.length === 3
    );
  }
  if (
    id === 77 &&
    (first.entries.length !== 3 ||
      !first.entries.some(
        ({ file, entry }) =>
          /[.]tsx?$/.test(file) &&
          Array.isArray(entry.astRules) &&
          entry.astRules.length === 2,
      ))
  )
    return false;
  if (
    id === 76 &&
    (first.entries.length !== 1 || !/[.]tsx?$/.test(first.entries[0]!.file))
  )
    return false;
  return first.entries.every(
    ({ file, entry }) =>
      entry.patchStrategy === "ast" &&
      Array.isArray(entry.astRules) &&
      entry.astRules.every((rule) =>
        runs.some(
          (run) =>
            run.index < first.index &&
            run.input.pattern === record(rule).pattern &&
            previewMatches(
              run,
              first.resolve(file),
              record(rule).expectedMatches,
            ),
        ),
      ),
  );
}
export function batchContractErrors(
  evaluation: EvalCase,
  invocations: Invocation[],
  report: string,
  roots: string[],
) {
  const calls = invocations.map((call) =>
    parseCall(call, roots[0] ?? process.cwd()),
  );
  if (evaluation.id === 74) {
    const write = calls.find((c) => c.tool === "file_write");
    if (write) {
      const missing = evaluation.files.filter(
        (file) => !Object.keys(write.receipt(file)).length,
      );
      if (missing.length)
        return missing.map(
          (file) => "output does not prove file result: " + file,
        );
    }
  }
  return verifyBatch(evaluation, calls, report, roots)
    ? []
    : ["invalid batch evidence for case " + evaluation.id];
}
