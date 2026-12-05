// The database uses numeric(12,4), leaving eight digits before the decimal point.
const MAX_CENTS = 9_999_999_999;

export class LedgerError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function cents(value: unknown): number {
  if (typeof value !== "string" && typeof value !== "number") throw new LedgerError("Invalid amount");
  const raw = String(value).trim().replace(/^\./, "0.");
  if (!/^\d+(?:\.\d{0,2}0*)?$/.test(raw)) throw new LedgerError("Use a nonnegative amount in dollars and cents");
  const [whole, fraction = ""] = raw.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
  if (!Number.isSafeInteger(result) || result > MAX_CENTS) throw new LedgerError("Amount is too large");
  return result;
}

export function positiveAmount(value: unknown): number {
  const amount = cents(value);
  if (amount === 0) throw new LedgerError("Amount must be positive");
  return amount / 100;
}

export function memberId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
    throw new LedgerError("Invalid participant");
  }
  return value;
}

type Part = { userId: number; amount: number };

// Largest-remainder allocation in integer units. Equal remainders follow input order.
// Callers use at most 10,000 basis points, or scale ledger cents to 10,000.
export function allocate(units: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) throw new LedgerError("Choose at least one participant");
  const allocations = weights.map(w => Math.floor((units * w) / sum));
  const order = weights.map((w, i) => ({ i, rest: (units * w) % sum }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  const remainder = units - allocations.reduce((a, b) => a + b, 0);
  for (let i = 0; i < remainder; i++) allocations[order[i].i]++;
  return allocations;
}

export function expenseSplits(total: unknown, mode: unknown, input: unknown): Part[] {
  const totalCents = cents(total);
  if (!totalCents || !Array.isArray(input) || input.length === 0) throw new LedgerError("Enter a positive amount and choose participants");
  const ids = input.map(s => memberId(s?.userId));
  if (new Set(ids).size !== ids.length) throw new LedgerError("Each participant may appear only once");

  let amounts: number[];
  if (mode === "equal") {
    amounts = allocate(totalCents, ids.map(() => 1));
  } else if (mode === "percentage" && input.some(s => s.percentage !== undefined)) {
    const weights = input.map(s => cents(s.percentage));
    if (weights.reduce((a, b) => a + b, 0) !== 10000) throw new LedgerError("Percentages must total 100%");
    amounts = allocate(totalCents, weights);
  } else if (mode === "exact" || mode === "percentage") {
    // Previously shipped clients send allocated amounts, including for percentages.
    amounts = input.map(s => cents(s.amount));
    if (amounts.reduce((a, b) => a + b, 0) !== totalCents) throw new LedgerError("Split amounts must equal the expense total");
  } else {
    throw new LedgerError("Unknown split type");
  }
  return ids.map((userId, i) => ({ userId, amount: amounts[i] / 100 }));
}

export function formSplits(total: string, mode: string, selected: number[], exact: Record<number, string>, pct: Record<number, string>) {
  const values = mode === "exact" ? exact : pct;
  const input = mode === "equal" ? selected.map(userId => ({ userId })) :
    Object.entries(values).filter(([, value]) => value.trim() !== "" && Number(value) !== 0)
      .map(([id, value]) => mode === "exact" ? { userId: Number(id), amount: value } : { userId: Number(id), percentage: value });
  const splits = expenseSplits(total, mode, input);
  return mode === "percentage" ? splits.map(s => ({ ...s, percentage: pct[s.userId] })) : splits;
}
