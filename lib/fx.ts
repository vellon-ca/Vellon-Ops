import "server-only";

// Exchange rates to CAD, for the revenue screens' combined total ONLY. Never
// for an invoice, a charge or a stored figure.
//
// Source: Bank of Canada Valet (free, no key). A past month uses that month's
// average, so its total never moves; the current month (no average yet) uses
// the latest daily rate. Any missing rate is an error, never 1:1.

const VALET = "https://www.bankofcanada.ca/valet/observations";
const SERIES = new Set(["USD", "GBP", "EUR"]);

/** CAD per unit, keyed `${currency}|${month}` with month 'YYYY-MM-01'. */
export type CadRates = Map<string, number>;

type Observation = { d: string } & Record<string, { v: string } | string>;

async function observations(path: string): Promise<Observation[]> {
  const res = await fetch(`${VALET}/${path}`, {
    signal: AbortSignal.timeout(6000),
    next: { revalidate: 6 * 3600 },
  });
  if (!res.ok) throw new Error(`Bank of Canada answered ${res.status}.`);
  return ((await res.json()) as { observations?: Observation[] }).observations ?? [];
}

const valueOf = (o: Observation | undefined, series: string): number | null => {
  const cell = o?.[series];
  const v = typeof cell === "object" ? Number(cell.v) : NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
};

export async function fetchCadRates(currencies: string[], months: string[]): Promise<CadRates> {
  const unknown = currencies.find((c) => !SERIES.has(c));
  if (unknown) throw new Error(`No exchange rate source for ${unknown}.`);
  if (currencies.length === 0 || months.length === 0) return new Map();

  const first = [...months].sort()[0];
  const [monthly, daily] = await Promise.all([
    observations(`${currencies.map((c) => `FXM${c}CAD`).join(",")}/json?start_date=${first}`),
    // Several days back: a holiday can leave the newest day without a value.
    observations(`${currencies.map((c) => `FX${c}CAD`).join(",")}/json?recent=10`),
  ]);
  const byMonth = new Map(monthly.map((o) => [o.d.slice(0, 7), o]));
  const newestFirst = [...daily].sort((a, b) => b.d.localeCompare(a.d));

  const out: CadRates = new Map();
  for (const c of currencies) {
    const latest = newestFirst.map((o) => valueOf(o, `FX${c}CAD`)).find((v) => v !== null) ?? null;
    for (const m of months) {
      const rate = valueOf(byMonth.get(m.slice(0, 7)), `FXM${c}CAD`) ?? latest;
      if (rate === null) throw new Error(`No ${c} exchange rate for ${m.slice(0, 7)}.`);
      out.set(`${c}|${m}`, rate);
    }
  }
  return out;
}
