import { expect, test } from "bun:test";

import {
  LEAN_CALL_TARGETS,
  type Measurements,
  qualifyLean,
  ROUNDS,
} from "../../scripts/benchmark/lean-gate.ts";

const task = "partial-batch";
function row(wallMs: number): Measurements {
  return Object.fromEntries(
    Object.entries(LEAN_CALL_TARGETS).map(([id, calls]) => [
      id,
      { calls, wallMs, outputBytes: 100 },
    ]),
  ) as Measurements;
}

function rounds() {
  return Array.from({ length: ROUNDS }, () => row(10));
}

test("one spike passes at the exact same-runner median and payload limits", () => {
  const reference = [12, 9, 8, 10.25, 11].map(row);
  const candidate = [20.5, 20, 999, 19, 20.5].map(row);
  candidate[0][task].outputBytes = 120;
  candidate[0]["broad-symbol-search"].calls = 2;
  expect(() => qualifyLean(row(1), reference, candidate)).not.toThrow();
});

test("load drift does not compare unrelated patch samples", () => {
  const reference = [523.445, 285.149, 155.09, 86.504, 88.164].map(row);
  const candidate = [469.976, 445.481, 244.479, 332.861, 93.705].map(row);
  expect(() => qualifyLean(row(1), reference, candidate)).not.toThrow();
});

test("matching rounds exposes regressions hidden by equal independent medians", () => {
  const reference = [1, 2, 10, 20, 100].map(row);
  const candidate = [10, 20, 100, 1, 2].map(row);
  expect(() => qualifyLean(row(1), reference, candidate)).toThrow(
    "paired 2x budget",
  );
});

test("the exact paired limit passes with two outliers", () => {
  const reference = [1, 2, 3, 4, 5].map(row);
  const candidate = [2, 4, 6, 99, 99].map(row);
  expect(() => qualifyLean(row(1), reference, candidate)).not.toThrow();
});

test("three slow samples fail without rounding or using static baseline timing", () => {
  const candidate = rounds();
  for (const index of [0, 1, 4]) candidate[index][task].wallMs = 20.001;
  expect(() => qualifyLean(row(999), rounds(), candidate)).toThrow(
    /partial-batch: median wallMs/,
  );
});

test("both sides require exactly five complete rounds", () => {
  expect(ROUNDS).toBe(5);
  expect(() => qualifyLean(row(1), rounds().slice(1), rounds())).toThrow(
    "reference: expected 5",
  );
  expect(() => qualifyLean(row(1), rounds(), [...rounds(), row(1)])).toThrow(
    "candidate: expected 5",
  );
  expect(() => qualifyLean({} as Measurements, rounds(), rounds())).toThrow(
    "baseline: missing",
  );
  const sparse = rounds();
  delete sparse[3];
  expect(() => qualifyLean(row(1), rounds(), sparse)).toThrow(
    "candidate round 4: missing",
  );
});

test("rejects malformed metrics even in a single sample", () => {
  for (const [key, value] of [
    ["wallMs", Infinity],
    ["wallMs", Number.MAX_VALUE],
    ["outputBytes", Number.MAX_VALUE],
    ["wallMs", NaN],
    ["wallMs", 0],
    ["calls", 0],
    ["calls", 1.5],
    ["outputBytes", -1],
    ["outputBytes", 1.5],
  ] as const) {
    const reference = rounds();
    reference[4][task][key] = value;
    expect(() => qualifyLean(row(1), reference, rounds())).toThrow(
      `invalid ${key}`,
    );
  }
});

test("a single call or payload overrun fails on either side", () => {
  for (const side of ["candidate", "reference"] as const) {
    const samples = { candidate: rounds(), reference: rounds() };
    const run = () => qualifyLean(row(1), samples.reference, samples.candidate);
    const sample = samples[side][2][task];
    sample.calls = 2;
    expect(run).toThrow(`${side} round 3 ${task}: 2 calls`);
    sample.calls = 1;
    sample.outputBytes = 121;
    expect(run).toThrow(`${side} round 3 ${task}: outputBytes 121`);
  }
});
