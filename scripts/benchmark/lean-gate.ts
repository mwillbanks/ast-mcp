export const LEAN_CALL_TARGETS = {
  "literal-search-large-file": 1,
  "broad-symbol-search": 1,
  "same-file-callers": 1,
  "match-lines-read": 1,
  "partial-batch": 1,
  "patch-from-read-sha": 2,
} as const;
export type LeanTaskId = keyof typeof LEAN_CALL_TARGETS;

// broad-symbol-search may spend one extra continuation call, only when the
// first page reports truncation.
export const LEAN_MAX_CALLS: Record<LeanTaskId, number> = {
  ...LEAN_CALL_TARGETS,
  "broad-symbol-search": 2,
};

export const ROUNDS = 5;
export type Measurements = Record<
  LeanTaskId,
  { calls: number; wallMs: number; outputBytes: number }
>;

function measurement(row: Measurements, task: LeanTaskId, label: string) {
  const value = row?.[task];
  if (!value) throw new Error(`${label}: missing ${task}`);
  const { calls, wallMs, outputBytes } = value;
  if (!Number.isSafeInteger(calls) || calls <= 0)
    throw new Error(`${label} ${task}: invalid calls`);
  if (!Number.isSafeInteger(outputBytes) || outputBytes <= 0)
    throw new Error(`${label} ${task}: invalid outputBytes`);
  if (typeof wallMs !== "number" || !Number.isFinite(wallMs * 2) || wallMs <= 0)
    throw new Error(`${label} ${task}: invalid wallMs`);
  return value;
}

function validatedTimes(
  samples: Measurements[],
  side: string,
  task: LeanTaskId,
  maxBytes: number,
): number[] {
  if (!Array.isArray(samples) || samples.length !== ROUNDS)
    throw new Error(`${side}: expected ${ROUNDS} rounds`);
  return Array.from(samples, (row, index) => {
    const label = `${side} round ${index + 1}`;
    const { calls, outputBytes, wallMs } = measurement(row, task, label);
    if (calls > LEAN_MAX_CALLS[task])
      throw new Error(
        `${label} ${task}: ${calls} calls exceed ${LEAN_MAX_CALLS[task]}`,
      );
    if (outputBytes > maxBytes)
      throw new Error(
        `${label} ${task}: outputBytes ${outputBytes} exceeds ${maxBytes}`,
      );
    return wallMs;
  });
}

export function qualifyLean(
  baseline: Measurements,
  reference: Measurements[],
  candidate: Measurements[],
): void {
  for (const task of Object.keys(LEAN_CALL_TARGETS) as LeanTaskId[]) {
    const prior = measurement(baseline, task, "baseline");
    const maxBytes = Math.floor(prior.outputBytes * 1.2);
    const before = validatedTimes(reference, "reference", task, maxBytes);
    const after = validatedTimes(candidate, "candidate", task, maxBytes);
    // Compare within each alternating pair before taking the median. Sorting
    // each side independently can compare samples from different load regimes.
    const margins = after.map((time, index) => time - 2 * before[index]!);
    const median = margins.sort((a, b) => a - b)[Math.floor(ROUNDS / 2)]!;
    if (median > 0)
      throw new Error(
        `${task}: median wallMs over paired 2x budget by ${median} ms; reference ${before.join(", ")}; candidate ${after.join(", ")}`,
      );
  }
}
