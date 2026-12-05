export interface BalanceSummary {
  balance: number;
  owedToYou: number;
  youOwe: number;
}

export function summarizeGroupBalances(amounts: number[]): BalanceSummary {
  let owedToYouCents = 0;
  let youOweCents = 0;
  for (const amount of amounts) {
    const cents = Math.round(amount * 100);
    if (cents > 0) owedToYouCents += cents;
    else youOweCents -= cents;
  }
  return {
    balance: (owedToYouCents - youOweCents) / 100,
    owedToYou: owedToYouCents / 100,
    youOwe: youOweCents / 100,
  };
}
