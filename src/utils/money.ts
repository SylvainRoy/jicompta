export function toCents(amount: number): number {
  return Number.isFinite(amount) ? Math.round(amount * 100) : Number.NaN;
}

export function fromCents(cents: number): number {
  return cents / 100;
}

export function sumAmounts(amounts: number[]): number {
  return fromCents(amounts.reduce((total, amount) => total + toCents(amount), 0));
}

export function amountsEqual(a: number, b: number): boolean {
  return toCents(a) === toCents(b);
}
