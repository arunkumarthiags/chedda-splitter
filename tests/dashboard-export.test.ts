import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { summarizeGroupBalances } from "../shared/balance-summary.ts";
import { quoteCsvText } from "../server/csv.ts";

test("gross obligations survive offsetting groups", () => {
  deepStrictEqual(summarizeGroupBalances([100, -100]), {
    balance: 0, owedToYou: 100, youOwe: 100,
  });
  deepStrictEqual(summarizeGroupBalances([0.1, 0.2, -2.4]), {
    balance: -2.1, owedToYou: 0.3, youOwe: 2.4,
  });
  deepStrictEqual(summarizeGroupBalances([]), {
    balance: 0, owedToYou: 0, youOwe: 0,
  });
});

test("CSV text preserves delimiters, quotes and multiline notes", () => {
  strictEqual(quoteCsvText('Lunch, "beach"\nnext day'), '"Lunch, ""beach""\nnext day"');
  strictEqual(quoteCsvText(""), '""');
});

test("spreadsheet formula markers remain text, even after leading whitespace", () => {
  for (const value of ["=1+1", "+1", "-1", "@name", "  =1", "\uFEFF=1", "\ttext", "\rtext", "＝1"]) {
    strictEqual(quoteCsvText(value), '"' + "'" + value + '"');
  }
});
