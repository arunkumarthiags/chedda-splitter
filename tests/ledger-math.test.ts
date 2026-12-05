import assert from "node:assert/strict";
import { test } from "node:test";
import { allocate, cents, expenseSplits, formSplits, positiveAmount } from "../shared/ledger.ts";

test("parses cents within the PostgreSQL numeric range", () => {
  assert.equal(cents("99999999.9900"), 9999999999);
  assert.equal(positiveAmount("0.01"), 0.01);
  assert.equal(cents(".50"), 50);
  for (const amount of ["1.005", "2oops", 1e8, Infinity, NaN, -1, null, true]) {
    assert.throws(() => cents(amount));
  }
  assert.throws(() => positiveAmount(0));
});

test("equal splits allocate every cent even when there are more people than cents", () => {
  const parts = expenseSplits(0.02, "equal", [1, 2, 3, 4].map(userId => ({ userId })));
  assert.deepEqual(parts.map(p => p.amount), [0.01, 0.01, 0, 0]);
});

test("percentages and exact splits use consistent cent totals", () => {
  const parts = formSplits("0.03", "percentage", [], {}, { 1: "25", 2: "25", 3: "50" });
  assert.equal(parts.reduce((sum, p) => sum + cents(p.amount), 0), 3);
  assert.deepEqual(expenseSplits(0.03, "percentage", parts).map(p => p.amount), [0.01, 0.01, 0.01]);
  assert.deepEqual(allocate(10000, [1, 1, 1]), [3334, 3333, 3333]);
  assert.throws(() => formSplits("100", "percentage", [], {}, { 1: "99.99" }));
  assert.throws(() => formSplits("5", "exact", [], { 1: "4.99" }, {}));
});

test("accepts legacy percentage requests when their amounts balance", () => {
  const parts = [{ userId: 1, amount: 1.25 }, { userId: 2, amount: 3.75 }];
  assert.deepEqual(expenseSplits(5, "percentage", parts), parts);
  assert.throws(() => expenseSplits(5, "percentage", [parts[0]]));
});

test("rejects invalid participants, duplicate shares, and negative exact allocations", () => {
  for (const input of [null, [], [{ userId: 0 }], [{ userId: 1 }, { userId: 1 }]]) {
    assert.throws(() => expenseSplits(1, "equal", input));
  }
  assert.throws(() => expenseSplits(2, "exact", [{ userId: 1, amount: -1 }, { userId: 2, amount: 3 }]));
});

test("allocates the exact total under a range of percentage rounding cases", () => {
  for (let total = 1; total < 2000; total++) {
    const result = allocate(total, [3333, 5000, 1667]);
    assert.equal(result.reduce((sum, x) => sum + x, 0), total);
    assert.ok(result.every(v => Number.isInteger(v) && v >= 0));
  }
});
