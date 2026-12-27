import "server-only";
import { spokeSupabase, type Spoke } from "@/lib/connectors/spoke";

// The spoke's revenue reports, as the Revenue screens and the invoices both read them.

export const round2 = (n: number) => Math.round(n * 100) / 100;

// Turn a "migration not applied yet" PostgREST error into an actionable message
// (mirrors the graceful degradation in the Health module). Returns null for any
// other error so real failures aren't masked.
export function isMissingSchema(err: { code?: string; message: string }): boolean {
  return (
    err.code === "PGRST202" || // RPC not found
    err.code === "PGRST205" || // table not found in schema cache
    /could not find|does not exist|not find the function|schema cache/i.test(
      err.message,
    )
  );
}

export function missingMigrationMsg(err: {
  code?: string;
  message: string;
}): string | null {
  return isMissingSchema(err)
    ? "Revenue needs four migrations applied, in order: 20260718_ride_completed_at.sql, 20260714_ops_revenue.sql, then 20260719_ride_fee_percent_snapshot.sql in the mgcj SQL editor (then NOTIFY pgrst, 'reload schema'), and 0002_invoices.sql in the vellon-ops hub SQL editor."
    : null;
}

// Every report row names its currency (mgcj 20261224010000). A row that does not
// is refused: read as CAD, a US company's fees would be added to Canadian ones.
export function rowCurrency(v: unknown): string {
  if (typeof v === "string" && /^[A-Z]{3}$/.test(v)) return v;
  throw new Error(
    "Revenue needs mgcj migration 20261224010000_ops_reports_by_currency.sql on this spoke.",
  );
}

// One row of the ops_revenue RPC (per company × month × payment_method).
export type RevRow = {
  company_id: string;
  company_name: string;
  fee_percent: number;
  month: string; // 'YYYY-MM-DD' (first of month, UTC)
  payment_method: string;
  ride_count: number;
  fares_total: number;
  fee_total: number;
  refund_total: number; // Vellon's realized loss from refunds (card-only)
  // GST/HST on fee_total, summed per ride on the spoke. 0 while Vellon's fee is
  // untaxed, and on a spoke that predates mgcj 20261013000000. Includes the tax
  // on booking_fee_total.
  fee_tax_total: number;
  // Passenger booking fees on CASH and ACCOUNT rides, pre-tax: Vellon's,
  // billed on the invoice (mgcj 20261113040000, 20261114030000). NOT in
  // fee_total. 0 on card rows (a card ride's booking fee is the company's) and
  // on a spoke that predates it.
  booking_fee_total: number;
  booking_fee_rides: number;
  currency: string;
};

// One row of ops_fee_breakdown (mgcj 20261208080000): company × month ×
// service type. Trip money is ops_revenue's, broken down (fee_total =
// ops_revenue's fee_total + booking_fee_total); charged cancellations are NOT in
// ops_revenue. Fee returns bucket by return month, as fetchFeeReturns does.
// Demo rides (rides.is_demo) are in neither.
export type FeeBreakdownRow = {
  company_id: string;
  company_name: string;
  month: string;
  service_type: "ride" | "delivery";
  trips: number;
  fares_total: number;
  fee_total: number;
  percent_fee: number;
  flat_fee: number; // booking fee (rides) / courier fee incl. Priority (deliveries)
  priority_fee: number;
  priority_trips: number;
  returned: number;
  kept: number;
  cancels: number;
  cancel_fee: number; // Vellon's flat fee on charged cancellations, pre-tax
  cancel_fee_tax: number;
  cancel_company_fee: number;
  fee_returns: number;
  fee_returned: number; // pre-tax
  fee_tax_returned: number;
  currency: string;
};

export async function fetchRevRows(
  spoke: Spoke,
  fromISO: string,
  toISO: string,
): Promise<RevRow[]> {
  const mgcj = spokeSupabase(spoke);
  const { data, error } = await mgcj.rpc("ops_revenue", {
    p_from: fromISO,
    p_to: toISO,
  });
  if (error) throw new Error(missingMigrationMsg(error) ?? error.message);
  return (data ?? []).map((r: RevRow) => ({
    ...r,
    fee_percent: Number(r.fee_percent),
    ride_count: Number(r.ride_count),
    fares_total: Number(r.fares_total),
    fee_total: Number(r.fee_total),
    refund_total: Number(r.refund_total ?? 0),
    fee_tax_total: Number(r.fee_tax_total ?? 0),
    booking_fee_total: Number(r.booking_fee_total ?? 0),
    booking_fee_rides: Number(r.booking_fee_rides ?? 0),
    currency: rowCurrency(r.currency),
  }));
}

// Vellon's fee returned to a company (mgcj 20261013010000), one row per
// company × currency × month OF THE RETURN. `fee` excludes the tax; `tax` is the GST/HST
// that went back with it. Read by both the revenue rollup and the invoice
// generator so the screen and the document cannot bucket a return differently.
// A spoke that predates the migration has no such column and no returns.
export type FeeReturn = {
  companyId: string;
  companyName: string;
  month: string;
  fee: number;
  tax: number;
  count: number;
  currency: string;
};

export async function fetchFeeReturns(
  spoke: Spoke,
  fromISO: string,
  toISO: string,
): Promise<FeeReturn[]> {
  const { data, error } = await spokeSupabase(spoke)
    .from("rides")
    .select(
      "company_id, application_fee_returned_at, application_fee_returned_cents, application_fee_tax_returned_cents, currency, companies(name)",
    )
    .gte("application_fee_returned_at", fromISO)
    .lt("application_fee_returned_at", toISO)
    // Demo rides (pitch companies in demo mode) are never Vellon's money.
    .eq("is_demo", false);
  if (error) {
    // Without is_demo the spoke predates mgcj 20261208070000. Say so rather
    // than answer "no returns" (the old 42703 fallback would hide them all).
    if (/is_demo/.test(error.message))
      throw new Error(
        "Revenue needs mgcj migration 20261208070000_ride_is_demo.sql on this spoke.",
      );
    if (/currency/.test(error.message)) rowCurrency(null); // throws, naming the migration
    if (error.code === "42703" || isMissingSchema(error)) return [];
    throw new Error(error.message);
  }
  const out = new Map<string, FeeReturn>();
  for (const r of data ?? []) {
    const month = `${String(r.application_fee_returned_at).slice(0, 7)}-01`;
    const currency = rowCurrency(r.currency);
    const key = `${r.company_id}|${currency}|${month}`;
    // supabase-js types a to-one embed as an array; at runtime it is one object.
    const co = r.companies as unknown as { name: string } | { name: string }[] | null;
    const companyName = (Array.isArray(co) ? co[0]?.name : co?.name) ?? "Unknown company";
    const e =
      out.get(key) ?? { companyId: r.company_id, companyName, month, fee: 0, tax: 0, count: 0, currency };
    const total = Number(r.application_fee_returned_cents ?? 0);
    const tax = Number(r.application_fee_tax_returned_cents ?? 0);
    e.fee += (total - tax) / 100;
    e.tax += tax / 100;
    e.count += 1;
    out.set(key, e);
  }
  return [...out.values()];
}

export async function fetchFeeBreakdown(
  spoke: Spoke,
  fromISO: string,
  toISO: string,
): Promise<FeeBreakdownRow[] | null> {
  const { data, error } = await spokeSupabase(spoke).rpc("ops_fee_breakdown", {
    p_from: fromISO,
    p_to: toISO,
  });
  if (error) {
    if (isMissingSchema(error)) return null;
    throw new Error(error.message);
  }
  const num = (v: unknown) => Number(v ?? 0);
  return (data ?? []).map((r: Record<string, unknown>) => ({
    company_id: String(r.company_id),
    company_name: String(r.company_name),
    month: String(r.month),
    service_type: r.service_type === "delivery" ? "delivery" : "ride",
    trips: num(r.trips),
    fares_total: num(r.fares_total),
    fee_total: num(r.fee_total),
    percent_fee: num(r.percent_fee),
    flat_fee: num(r.flat_fee),
    priority_fee: num(r.priority_fee),
    priority_trips: num(r.priority_trips),
    returned: num(r.returned),
    kept: num(r.kept),
    cancels: num(r.cancels),
    cancel_fee: num(r.cancel_fee),
    cancel_fee_tax: num(r.cancel_fee_tax),
    cancel_company_fee: num(r.cancel_company_fee),
    fee_returns: num(r.fee_returns),
    fee_returned: num(r.fee_returned),
    fee_tax_returned: num(r.fee_tax_returned),
    currency: rowCurrency(r.currency),
  }));
}

// UTC month starts. month = 'YYYY-MM'. ops_revenue reads them as month LABELS
// and buckets by each company's local month (mgcj 20261024020000).
export function monthBounds(month: string): { start: string; next: string; first: string } {
  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const next = new Date(Date.UTC(y, m, 1));
  return {
    start: start.toISOString(),
    next: next.toISOString(),
    first: start.toISOString().slice(0, 10),
  };
}
