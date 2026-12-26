// Money formatting. The currency is always an argument with no default: an
// amount whose currency is unknown must not print as Canadian dollars.

/** On screen: "$12.34" for CAD, "US$12.34", "£12.34", "€12.34". */
export function formatMoney(amount: number, currency: string, digits = 2): string {
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency,
    maximumFractionDigits: digits,
  }).format(amount);
}

const DOCUMENT_SYMBOL: Record<string, string> = { CAD: "$", USD: "US$", GBP: "£", EUR: "€" };

/**
 * On an invoice (PDF, email): "$1234.56", no thousands separator, as every
 * issued Canadian invoice prints. Throws on an unknown currency.
 */
export function documentMoney(currency: string): (amount: number) => string {
  const symbol = DOCUMENT_SYMBOL[currency];
  if (!symbol) throw new Error(`No invoice format for currency "${currency}".`);
  return (n) => `${n <= -0.005 ? "-" : ""}${symbol}${Math.abs(n).toFixed(2)}`;
}

/** CAD first, then alphabetical: the order every screen lists currencies in. */
export function sortCurrencies(list: Iterable<string>): string[] {
  return [...new Set(list)].sort((a, b) =>
    a === b ? 0 : a === "CAD" ? -1 : b === "CAD" ? 1 : a.localeCompare(b),
  );
}
