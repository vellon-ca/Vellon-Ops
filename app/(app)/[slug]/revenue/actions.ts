"use server";

import { requirePlatformOwner } from "@/lib/auth/guard";
import {
  loadSpoke,
  spokeSupabase,
  spokeStripeGet,
  spokeStripePost,
  spokeStripeConfigured,
  assertHubWritable,
  assertEmailAllowed,
  SpokeWriteBlocked,
  type Spoke,
} from "@/lib/connectors/spoke";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { writeAudit } from "@/lib/audit";
import { getPlatformSettings } from "@/app/(app)/[slug]/configuration/actions";
import { buildInvoicePdf, type InvoiceAccountSection, type InvoiceTaxLine } from "@/lib/pdf/invoice";
import { buildInvoiceEmailHtml } from "@/lib/email/invoiceEmail";
import { documentMoney, sortCurrencies } from "@/lib/money";
import { fetchCadRates, type CadRates } from "@/lib/fx";
import { closeTabMonth, tabRpc, tabStartsOn, TabNotInstalled, type TabInvoice } from "@/lib/tab";

const RESEND_FROM_ADDRESS = "Vellon <billing@vellon.ca>";

const round2 = (n: number) => Math.round(n * 100) / 100;

// Turn a "migration not applied yet" PostgREST error into an actionable message
// (mirrors the graceful degradation in the Health module). Returns null for any
// other error so real failures aren't masked.
function isMissingSchema(err: { code?: string; message: string }): boolean {
  return (
    err.code === "PGRST202" || // RPC not found
    err.code === "PGRST205" || // table not found in schema cache
    /could not find|does not exist|not find the function|schema cache/i.test(
      err.message,
    )
  );
}

function missingMigrationMsg(err: {
  code?: string;
  message: string;
}): string | null {
  return isMissingSchema(err)
    ? "Revenue needs four migrations applied, in order: 20260718_ride_completed_at.sql, 20260714_ops_revenue.sql, then 20260719_ride_fee_percent_snapshot.sql in the mgcj SQL editor (then NOTIFY pgrst, 'reload schema'), and 0002_invoices.sql in the vellon-ops hub SQL editor."
    : null;
}

// Every report row names its currency (mgcj 20261224010000). A row that does not
// is refused: read as CAD, a US company's fees would be added to Canadian ones.
function rowCurrency(v: unknown): string {
  if (typeof v === "string" && /^[A-Z]{3}$/.test(v)) return v;
  throw new Error(
    "Revenue needs mgcj migration 20261224010000_ops_reports_by_currency.sql on this spoke.",
  );
}

// Dispute costs live in their own table with their own migration — point at
// that one rather than the Revenue list, which would send you to the wrong
// SQL editor entirely.
function missingDisputeMigrationMsg(err: {
  code?: string;
  message: string;
}): string | null {
  return isMissingSchema(err)
    ? "Dispute costs need 0006_dispute_costs.sql applied in the vellon-ops hub SQL editor (not the mgcj one)."
    : null;
}

// One row of the ops_revenue RPC (per company × month × payment_method).
type RevRow = {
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
type FeeBreakdownRow = {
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

export type ServiceType = "ride" | "delivery";

export type ServiceFees = {
  trips: number;
  percentFee: number;
  flatFee: number; // booking fee on rides; courier fee + Priority on deliveries
  priorityFee: number;
  priorityTrips: number;
  returned: number; // deliveries sent back to the sender
  kept: number; // returns left with the company
  cancels: number;
  cancelFee: number;
  feeReturned: number;
  // percentFee + flatFee + cancelFee − feeReturned. Old-path refund losses
  // (ops_revenue refund_total) are not split by type and are not in here.
  total: number;
};

export type RevenueSummary = {
  from: string;
  to: string;
  /** What every amount below is in. */
  currency: string;
  // Rides / deliveries split (mgcj 20261208080000). null = the spoke doesn't
  // have the report yet; cancellation fees are then missing from the totals.
  byService: Record<ServiceType, ServiceFees> | null;
  byCompanyService: {
    companyId: string;
    companyName: string;
    currency: string; // the company's own, also when the amounts are converted
    ride: number;
    delivery: number;
    deliveries: number;
  }[];
  totals: {
    fares: number;
    fee: number; // NET of refunds
    cardFee: number; // NET of refunds (refunds are card-only)
    // Billed on the monthly document: cash AND account rides (Vellon collected
    // nothing on either). accountFee is the account part of it.
    cashFee: number;
    accountFee: number;
    refunds: number; // realized refund loss, netted out of fee/cardFee above
    // Vellon's fee handed back to companies (fee only, no tax), by date of
    // return. Also netted out of fee/cardFee above; its tax out of the tax below.
    feeReturned: number;
    // Vellon's flat fee on charged cancellations / no-shows (card, pre-tax).
    // In fee and cardFee above; its tax in feeTax / cardFeeTax.
    cancelFee: number;
    cancels: number;
    rides: number;
    // GST/HST charged on the fee. Owed to the CRA, never revenue, so it is in
    // none of the fee figures above. Card tax is already in hand (it rode in on
    // the application fee); cash tax is billed on the monthly document.
    feeTax: number;
    cardFeeTax: number;
    cashFeeTax: number;
  };
  byCompany: {
    companyId: string;
    companyName: string;
    currency: string; // the company's own, also when the amounts are converted
    cardFee: number;
    cashFee: number;
    totalFee: number;
    rides: number;
    fares: number;
  }[];
  byMonth: { month: string; cardFee: number; cashFee: number; totalFee: number }[];
};

export type Revenue = {
  /** Currencies with activity in the range. CAD is always listed, first. */
  currencies: string[];
  /** One summary per currency, exact, never converted. */
  byCurrency: Record<string, RevenueSummary>;
  /**
   * Everything together in CAD. With only Canadian companies it IS the CAD
   * summary. Otherwise foreign months are converted at Bank of Canada rates, so
   * it is approximate; null when the rates could not be read.
   */
  combined: RevenueSummary | null;
  /** Rates behind `combined`, CAD per unit, newest month. Empty = nothing converted. */
  rates: { currency: string; rate: number }[];
  ratesError: string | null;
};

// Turns a gate refusal into the same { ok: false } shape every caller already
// renders. A blocked write is an expected outcome on a dev spoke, not a crash.
function blocked(e: unknown): { ok: false; error: string } | null {
  return e instanceof SpokeWriteBlocked ? { ok: false, error: e.message } : null;
}

async function fetchRevRows(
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
type FeeReturn = {
  companyId: string;
  companyName: string;
  month: string;
  fee: number;
  tax: number;
  count: number;
  currency: string;
};

async function fetchFeeReturns(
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

async function fetchFeeBreakdown(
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

// Contiguous list of UTC month-firsts ('YYYY-MM-01') in [fromISO, toISO). Used
// to zero-fill months with no rides so charts show a real axis, not a compressed
// one that omits empty months and mis-highlights the latest point.
function enumerateMonths(fromISO: string, toISO: string): string[] {
  const from = new Date(fromISO);
  const to = new Date(toISO);
  const out: string[] = [];
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (d < to) {
    out.push(
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`,
    );
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
}

// UTC month starts. month = 'YYYY-MM'. ops_revenue reads them as month LABELS
// and buckets by each company's local month (mgcj 20261024020000).
function monthBounds(month: string): { start: string; next: string; first: string } {
  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const next = new Date(Date.UTC(y, m, 1));
  return {
    start: start.toISOString(),
    next: next.toISOString(),
    first: start.toISOString().slice(0, 10),
  };
}

// One set of report rows, all in `currency`, reduced to the screen's figures.
// nativeCurrency is the company's own: the same, unless the rows were converted.
type Native<T> = T & { nativeCurrency: string };
type RevenueInput = {
  rows: Native<RevRow>[];
  returns: Native<FeeReturn>[];
  breakdown: Native<FeeBreakdownRow>[] | null;
};

function summarizeRevenue(
  { rows, returns, breakdown }: RevenueInput,
  currency: string,
  input: { fromISO: string; toISO: string },
): RevenueSummary {
  const totals = {
    fares: 0, fee: 0, cardFee: 0, cashFee: 0, accountFee: 0, refunds: 0, rides: 0,
    feeTax: 0, cardFeeTax: 0, cashFeeTax: 0, feeReturned: 0,
    cancelFee: 0, cancels: 0,
  };
  const companies = new Map<string, RevenueSummary["byCompany"][number]>();
  const months = new Map<string, RevenueSummary["byMonth"][number]>();

  for (const r of rows) {
    const isCard = r.payment_method === "card";
    // Net Vellon's realized refund loss out of the fee. Refunds are card-only
    // (refund_total is 0 on cash rows), so this only ever reduces card fees —
    // cardFee + cashFee still equals totalFee. Cash booking fees are Vellon's
    // revenue too (0 on card rows).
    const netFee = r.fee_total + r.booking_fee_total - r.refund_total;
    totals.fares += r.fares_total;
    totals.fee += netFee;
    totals.refunds += r.refund_total;
    totals.rides += r.ride_count;
    totals.feeTax += r.fee_tax_total;
    if (isCard) {
      totals.cardFee += netFee;
      totals.cardFeeTax += r.fee_tax_total;
    } else {
      // Cash and account rides: both billed on the monthly document.
      totals.cashFee += netFee;
      totals.cashFeeTax += r.fee_tax_total;
      if (r.payment_method === "account") totals.accountFee += netFee;
    }

    const c =
      companies.get(r.company_id) ??
      {
        companyId: r.company_id,
        companyName: r.company_name,
        currency: r.nativeCurrency,
        cardFee: 0,
        cashFee: 0,
        totalFee: 0,
        rides: 0,
        fares: 0,
      };
    c.totalFee += netFee;
    c.rides += r.ride_count;
    c.fares += r.fares_total;
    if (isCard) c.cardFee += netFee;
    else c.cashFee += netFee;
    companies.set(r.company_id, c);

    const mo =
      months.get(r.month) ??
      { month: r.month, cardFee: 0, cashFee: 0, totalFee: 0 };
    mo.totalFee += netFee;
    if (isCard) mo.cardFee += netFee;
    else mo.cashFee += netFee;
    months.set(r.month, mo);
  }

  // Returned fees come off in the month of the RETURN, not the ride's — the
  // same month the company's document shows them. A month can therefore go
  // negative (a return with no card rides beside it); that is the truth.
  for (const f of returns) {
    totals.fee -= f.fee;
    totals.cardFee -= f.fee;
    totals.feeReturned += f.fee;
    totals.feeTax -= f.tax;
    totals.cardFeeTax -= f.tax;
    // A company with a return and no rides in the range still gets a row, or
    // the table would stop adding up to the tiles.
    const c =
      companies.get(f.companyId) ??
      {
        companyId: f.companyId,
        companyName: f.companyName,
        currency: f.nativeCurrency,
        cardFee: 0,
        cashFee: 0,
        totalFee: 0,
        rides: 0,
        fares: 0,
      };
    c.totalFee -= f.fee;
    c.cardFee -= f.fee;
    companies.set(f.companyId, c);
    const mo =
      months.get(f.month) ??
      { month: f.month, cardFee: 0, cashFee: 0, totalFee: 0 };
    mo.totalFee -= f.fee;
    mo.cardFee -= f.fee;
    months.set(f.month, mo);
  }

  // Charged cancellation fees: card, Vellon's flat fee, in the company's
  // month of the cancellation. Not in ops_revenue, so added here.
  const emptyService = (): ServiceFees => ({
    trips: 0, percentFee: 0, flatFee: 0, priorityFee: 0, priorityTrips: 0,
    returned: 0, kept: 0, cancels: 0, cancelFee: 0, feeReturned: 0, total: 0,
  });
  const byService: Record<ServiceType, ServiceFees> = {
    ride: emptyService(),
    delivery: emptyService(),
  };
  const companyService = new Map<string, RevenueSummary["byCompanyService"][number]>();
  for (const b of breakdown ?? []) {
    if (b.cancel_fee !== 0 || b.cancel_fee_tax !== 0) {
      totals.fee += b.cancel_fee;
      totals.cardFee += b.cancel_fee;
      totals.cancelFee += b.cancel_fee;
      totals.feeTax += b.cancel_fee_tax;
      totals.cardFeeTax += b.cancel_fee_tax;
      const c =
        companies.get(b.company_id) ??
        {
          companyId: b.company_id,
          companyName: b.company_name,
          currency: b.nativeCurrency,
          cardFee: 0,
          cashFee: 0,
          totalFee: 0,
          rides: 0,
          fares: 0,
        };
      c.totalFee += b.cancel_fee;
      c.cardFee += b.cancel_fee;
      companies.set(b.company_id, c);
      const mo =
        months.get(b.month) ??
        { month: b.month, cardFee: 0, cashFee: 0, totalFee: 0 };
      mo.totalFee += b.cancel_fee;
      mo.cardFee += b.cancel_fee;
      months.set(b.month, mo);
    }
    totals.cancels += b.cancels;

    const sv = byService[b.service_type];
    sv.trips += b.trips;
    sv.percentFee += b.percent_fee;
    sv.flatFee += b.flat_fee;
    sv.priorityFee += b.priority_fee;
    sv.priorityTrips += b.priority_trips;
    sv.returned += b.returned;
    sv.kept += b.kept;
    sv.cancels += b.cancels;
    sv.cancelFee += b.cancel_fee;
    sv.feeReturned += b.fee_returned;
    const net = b.fee_total + b.cancel_fee - b.fee_returned;
    sv.total += net;

    const cs =
      companyService.get(b.company_id) ??
      { companyId: b.company_id, companyName: b.company_name, currency: b.nativeCurrency, ride: 0, delivery: 0, deliveries: 0 };
    cs[b.service_type] += net;
    if (b.service_type === "delivery") cs.deliveries += b.trips;
    companyService.set(b.company_id, cs);
  }

  const fix = (n: number) => round2(n);
  const fixService = (v: ServiceFees): ServiceFees => ({
    ...v,
    percentFee: fix(v.percentFee),
    flatFee: fix(v.flatFee),
    priorityFee: fix(v.priorityFee),
    cancelFee: fix(v.cancelFee),
    feeReturned: fix(v.feeReturned),
    total: fix(v.total),
  });
  return {
    from: input.fromISO,
    to: input.toISO,
    currency,
    byService: breakdown
      ? { ride: fixService(byService.ride), delivery: fixService(byService.delivery) }
      : null,
    byCompanyService: [...companyService.values()]
      .map((c) => ({ ...c, ride: fix(c.ride), delivery: fix(c.delivery) }))
      .sort((a, b) => b.ride + b.delivery - (a.ride + a.delivery)),
    totals: {
      fares: fix(totals.fares),
      fee: fix(totals.fee),
      cardFee: fix(totals.cardFee),
      cashFee: fix(totals.cashFee),
      accountFee: fix(totals.accountFee),
      refunds: fix(totals.refunds),
      feeReturned: fix(totals.feeReturned),
      cancelFee: fix(totals.cancelFee),
      cancels: totals.cancels,
      rides: totals.rides,
      feeTax: fix(totals.feeTax),
      cardFeeTax: fix(totals.cardFeeTax),
      cashFeeTax: fix(totals.cashFeeTax),
    },
    byCompany: [...companies.values()]
      .map((c) => ({
        ...c,
        cardFee: fix(c.cardFee),
        cashFee: fix(c.cashFee),
        totalFee: fix(c.totalFee),
        fares: fix(c.fares),
      }))
      .sort((a, b) => b.totalFee - a.totalFee),
    // Zero-filled across the full requested range so a month with no rides
    // shows as an empty slot, not a gap the chart silently collapses.
    byMonth: enumerateMonths(input.fromISO, input.toISO).map((month) => {
      const m = months.get(month);
      return {
        month,
        cardFee: fix(m?.cardFee ?? 0),
        cashFee: fix(m?.cashFee ?? 0),
        totalFee: fix(m?.totalFee ?? 0),
      };
    }),
  };
}

// Every amount of every row to CAD at its own month's rate; counts and
// percentages untouched. The three lists of money columns are the ones
// summarizeRevenue reads.
function toCad(all: RevenueInput, rates: CadRates): RevenueInput {
  const rateOf = (currency: string, month: string): number => {
    if (currency === "CAD") return 1;
    const rate = rates.get(`${currency}|${month}`);
    if (rate === undefined) throw new Error(`No ${currency} exchange rate for ${month}.`);
    return rate;
  };
  const scale = <T extends { currency: string; month: string }>(
    list: T[],
    fields: (keyof T)[],
  ): T[] =>
    list.map((r) => {
      const rate = rateOf(r.currency, r.month);
      if (rate === 1) return r;
      const out = { ...r, currency: "CAD" };
      for (const f of fields) (out as Record<keyof T, unknown>)[f] = Number(r[f]) * rate;
      return out;
    });
  return {
    rows: scale(all.rows, [
      "fares_total", "fee_total", "refund_total", "fee_tax_total", "booking_fee_total",
    ]),
    returns: scale(all.returns, ["fee", "tax"]),
    breakdown:
      all.breakdown &&
      scale(all.breakdown, [
        "fares_total", "fee_total", "percent_fee", "flat_fee", "priority_fee", "cancel_fee",
        "cancel_fee_tax", "cancel_company_fee", "fee_returned", "fee_tax_returned",
      ]),
  };
}

export async function getRevenue(
  slug: string,
  input: {
  fromISO: string;
  toISO: string;
  },
): Promise<{ ok: true; data: Revenue } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    const [rows, returns, breakdown] = await Promise.all([
      fetchRevRows(spoke, input.fromISO, input.toISO),
      fetchFeeReturns(spoke, input.fromISO, input.toISO),
      fetchFeeBreakdown(spoke, input.fromISO, input.toISO),
    ]);
    const native = <T extends { currency: string }>(list: T[]): Native<T>[] =>
      list.map((r) => ({ ...r, nativeCurrency: r.currency }));
    const all: RevenueInput = {
      rows: native(rows),
      returns: native(returns),
      breakdown: breakdown && native(breakdown),
    };

    const every = [...all.rows, ...all.returns, ...(all.breakdown ?? [])];
    const currencies = sortCurrencies(["CAD", ...every.map((r) => r.currency)]);
    const byCurrency: Record<string, RevenueSummary> = {};
    for (const c of currencies) {
      byCurrency[c] = summarizeRevenue(
        {
          rows: all.rows.filter((r) => r.currency === c),
          returns: all.returns.filter((r) => r.currency === c),
          breakdown: all.breakdown && all.breakdown.filter((r) => r.currency === c),
        },
        c,
        input,
      );
    }

    const foreign = currencies.filter((c) => c !== "CAD");
    if (foreign.length === 0) {
      return {
        ok: true,
        data: { currencies, byCurrency, combined: byCurrency.CAD, rates: [], ratesError: null },
      };
    }
    // A failed rate lookup costs the combined view only; the exact per-currency
    // figures are still shown.
    let combined: RevenueSummary | null = null;
    let rates: Revenue["rates"] = [];
    let ratesError: string | null = null;
    try {
      const months = [
        ...new Set(every.filter((r) => r.currency !== "CAD").map((r) => r.month)),
      ].sort();
      const cad = await fetchCadRates(foreign, months);
      combined = summarizeRevenue(toCad(all, cad), "CAD", input);
      rates = foreign.map((currency) => ({
        currency,
        rate: cad.get(`${currency}|${months[months.length - 1]}`)!,
      }));
    } catch (e) {
      ratesError = (e as Error).message;
    }
    return { ok: true, data: { currencies, byCurrency, combined, rates, ratesError } };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Settlement reconciliation (live from mgcj) ──────────────────────
// "Where did each company's card money actually go this period?" — the
// company-wide rollup by settlement_route the per-ride views can't answer
// ("did my drivers get paid this week?"). Sums the frozen transfer_amount_cents
// snapshot per route; see 20260732_ops_settlement_reconciliation.sql for why
// that column (never a live re-derivation) and why card-only.
//
// Raw routes are folded into a handful of health-lensed STATES so the UI reads
// as an answer, not a taxonomy. Any route string not mapped here lands in
// 'other' rather than vanishing, so a future settlement_route value still shows.

export type SettlementState =
  | "paid_drivers"
  | "paid_companies"
  | "held"
  | "reversed"
  | "attention"
  | "unsettled"
  | "other";

// Note: reversed/clawed-back routes carry the ORIGINAL transfer_amount_cents,
// which slightly overstates a *partial* driver_fault refund (refund_reversed) —
// the snapshot isn't reduced by the clawed-back amount. Acceptable for this
// rollup (it lives in the non-additive 'other'/reversed bucket, not a paid-out
// figure); revisit only if partial refunds become common.
const ROUTE_STATE: Record<string, SettlementState> = {
  driver_transfer: "paid_drivers",
  company_transfer: "paid_companies",
  // Derived by ops_settlement_reconciliation, never stored: the ride was
  // charged on the company's OWN Stripe account (direct charge). Nothing was
  // transferred; the amount is what the company kept there after Vellon's
  // application fee and Stripe's processing cost.
  direct: "paid_companies",
  platform_invoiced: "held",
  transfer_reversed: "reversed",
  refund_reversed: "reversed",
  transfer_failed: "attention",
  reversal_failed: "attention",
  retransfer_failed: "attention",
  refund_review: "attention",
  unsettled: "unsettled",
};

const stateOf = (route: string): SettlementState => ROUTE_STATE[route] ?? "other";

type ReconRow = {
  company_id: string;
  company_name: string;
  settlement_route: string;
  ride_count: number;
  transfer_total: number; // major units of `currency`
  fares_total: number;
  currency: string;
};

export type SettlementReconciliation = {
  from: string;
  to: string;
  // Money + ride counts per health state, over the period.
  byState: Record<SettlementState, { amount: number; rides: number }>;
  totalTransferred: number; // everything, all states
  totalRides: number;
  attentionRides: number; // rides in the 'attention' state — the thing to act on
  // Per company, the driver/company share split by state. The columns are
  // exhaustive — paidDrivers + paidCompanies + held + attention + other == total
  // for every row (and the footer) — so the table always reconciles. `other`
  // folds reversed/unsettled/other-route money, which isn't cleanly "paid",
  // "held", or "actionable" but must still be somewhere for the row to balance.
  byCompany: {
    companyId: string;
    companyName: string;
    paidDrivers: number;
    paidCompanies: number;
    held: number;
    attention: number;
    other: number;
    total: number;
    rides: number;
  }[];
  // The raw route breakdown, for the detail table (most money first).
  byRoute: { route: string; state: SettlementState; amount: number; rides: number }[];
};

const emptyState = (): SettlementReconciliation["byState"] => ({
  paid_drivers: { amount: 0, rides: 0 },
  paid_companies: { amount: 0, rides: 0 },
  held: { amount: 0, rides: 0 },
  reversed: { amount: 0, rides: 0 },
  attention: { amount: 0, rides: 0 },
  unsettled: { amount: 0, rides: 0 },
  other: { amount: 0, rides: 0 },
});

/** Keyed by currency, CAD first. This is the companies' money: never converted or summed. */
export type SettlementByCurrency = Record<string, SettlementReconciliation>;

// One currency's rows folded into states, companies and routes.
function summarizeSettlement(
  rows: ReconRow[],
  input: { fromISO: string; toISO: string },
): SettlementReconciliation {
  const byState = emptyState();
  const byRoute = new Map<string, SettlementReconciliation["byRoute"][number]>();
  const companies = new Map<string, SettlementReconciliation["byCompany"][number]>();
  let totalTransferred = 0;
  let totalRides = 0;

  for (const r of rows) {
    const state = stateOf(r.settlement_route);
    byState[state].amount = round2(byState[state].amount + r.transfer_total);
    byState[state].rides += r.ride_count;
    totalTransferred = round2(totalTransferred + r.transfer_total);
    totalRides += r.ride_count;

    const rt =
      byRoute.get(r.settlement_route) ??
      { route: r.settlement_route, state, amount: 0, rides: 0 };
    rt.amount = round2(rt.amount + r.transfer_total);
    rt.rides += r.ride_count;
    byRoute.set(r.settlement_route, rt);

    const c =
      companies.get(r.company_id) ??
      {
        companyId: r.company_id,
        companyName: r.company_name,
        paidDrivers: 0,
        paidCompanies: 0,
        held: 0,
        attention: 0,
        other: 0,
        total: 0,
        rides: 0,
      };
    // Accumulate raw (unrounded) so the final round can't leave the columns
    // failing to sum to the total.
    if (state === "paid_drivers") c.paidDrivers += r.transfer_total;
    else if (state === "paid_companies") c.paidCompanies += r.transfer_total;
    else if (state === "held") c.held += r.transfer_total;
    else if (state === "attention") c.attention += r.transfer_total;
    // reversed / unsettled / other — clawed-back or never-transferred money;
    // parked here so every dollar lands in exactly one column.
    else c.other += r.transfer_total;
    c.rides += r.ride_count;
    companies.set(r.company_id, c);
  }

  // Round each column once, then define total as the sum of the rounded
  // columns — guarantees the row (and footer) reconciles to the cent.
  const byCompany = [...companies.values()].map((c) => {
    const paidDrivers = round2(c.paidDrivers);
    const paidCompanies = round2(c.paidCompanies);
    const held = round2(c.held);
    const attention = round2(c.attention);
    const other = round2(c.other);
    return {
      companyId: c.companyId,
      companyName: c.companyName,
      paidDrivers,
      paidCompanies,
      held,
      attention,
      other,
      total: round2(paidDrivers + paidCompanies + held + attention + other),
      rides: c.rides,
    };
  });

  return {
    from: input.fromISO,
    to: input.toISO,
    byState,
    totalTransferred: round2(totalTransferred),
    totalRides,
    attentionRides: byState.attention.rides,
    byCompany: byCompany.sort((a, b) => b.total - a.total),
    byRoute: [...byRoute.values()].sort((a, b) => b.amount - a.amount),
  };
}

export async function getSettlementReconciliation(
  slug: string,
  input: {
  fromISO: string;
  toISO: string;
  },
): Promise<
  { ok: true; data: SettlementByCurrency } | { ok: false; error: string }
> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    const mgcj = spokeSupabase(spoke);
    const { data: raw, error } = await mgcj.rpc("ops_settlement_reconciliation", {
      p_from: input.fromISO,
      p_to: input.toISO,
    });
    if (error) {
      const msg = isMissingSchema(error)
        ? "Settlement reconciliation needs 20260732_ops_settlement_reconciliation.sql applied in the mgcj SQL editor (then NOTIFY pgrst, 'reload schema')."
        : error.message;
      return { ok: false, error: msg };
    }

    const rows: ReconRow[] = (raw ?? []).map((r: ReconRow) => ({
      company_id: r.company_id,
      company_name: r.company_name,
      settlement_route: r.settlement_route,
      ride_count: Number(r.ride_count),
      transfer_total: Number(r.transfer_total),
      fares_total: Number(r.fares_total),
      currency: rowCurrency(r.currency),
    }));

    // Always at least CAD, so an empty range still says "no rides".
    const data: SettlementByCurrency = {};
    for (const c of sortCurrencies(["CAD", ...rows.map((r) => r.currency)]))
      data[c] = summarizeSettlement(rows.filter((r) => r.currency === c), input);
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Invoices (hub DB) ───────────────────────────────────────────────
export type Invoice = {
  id: string;
  company_id: string;
  company_name: string;
  // 0015_invoice_currency.sql. ISO 4217; every amount on the row is in it.
  currency: string;
  period_month: string;
  cash_fares_total: number;
  fee_percent: number;
  amount_due: number;
  ride_count: number;
  status: "draft" | "sent" | "paid" | "void";
  generated_at: string;
  sent_at: string | null;
  paid_at: string | null;
  invoice_number: string | null;
  pdf_path: string | null;
  // 0008_invoice_tax.sql. NULL throughout on any invoice generated before tax
  // was modelled, and on every invoice while Vellon is not registered — read
  // total_due as `total_due ?? amount_due`, never as 0.
  tax_label: string | null;
  tax_rate_percent: number | null;
  tax_amount: number | null;
  total_due: number | null;
  // 0009_invoice_card_section.sql. Vellon's fee on CARD fares, already
  // collected through Stripe — shown on the document, never payable. NULL on
  // rows generated before 0009.
  card_fares_total: number | null;
  card_fee_total: number | null;
  card_tax_amount: number | null;
  card_ride_count: number | null;
  // Fees Vellon RETURNED to the company during this period (by date of return,
  // whatever month the ride was in). card_fee_total / card_tax_amount above
  // stay as collected; these are the credit against them.
  card_fee_returned: number | null;
  card_tax_returned: number | null;
  card_fee_return_count: number | null;
  // 0014_invoice_card_cancellation_fees.sql. Vellon's flat fee on charged
  // cancellations / no-shows (card), pre-tax, already collected — stated,
  // never payable. NULL = none (and every older row).
  card_cancel_fee_total: number | null;
  card_cancel_fee_tax: number | null;
  card_cancel_count: number | null;
  // 0010_invoice_booking_fee.sql. Passenger booking fees on cash rides,
  // pre-tax, INCLUDED in amount_due. NULL = none (and every older row).
  cash_booking_fee_total: number | null;
  cash_booking_fee_count: number | null;
  // 0011_invoice_account_rides.sql. Rides billed to a business account:
  // payable like cash, fee and booking fees INCLUDED in amount_due, their tax
  // in tax_amount. NULL = none (and every older row).
  account_fares_total: number | null;
  account_ride_count: number | null;
  account_fee_total: number | null;
  account_booking_fee_total: number | null;
  account_booking_fee_count: number | null;
  // 0012_invoice_statement_card_credit.sql. Stripe's fee on business
  // statements charged by card this period, given back (capped at their
  // booking fees). PRE-TAX, already subtracted from amount_due; the tax in it
  // is already off tax_amount. NULL = none.
  account_card_processing_credit: number | null;
  account_card_processing_count: number | null;
  // 0016_invoice_corrections.sql. Corrections Vellon made on the tab this month,
  // signed and PRE-TAX, INCLUDED in amount_due; their tax is in tax_amount. NULL = none.
  correction_total: number | null;
  correction_count: number | null;
  /** Not a column. Its month is on the tab, so its payment is recorded there. */
  on_tab: boolean;
};

export async function listInvoices(
  slug: string,
  input: {
  month?: string; // 'YYYY-MM'
  },
): Promise<{ ok: true; data: Invoice[] } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  let q = supabaseAdmin
    .from("invoices")
    .select("*")
    .eq("project_slug", spoke.slug)
    .order("period_month", { ascending: false })
    .order("company_name", { ascending: true });
  if (input.month) q = q.eq("period_month", monthBounds(input.month).first);
  const { data, error } = await q;
  if (error) return { ok: false, error: missingMigrationMsg(error) ?? error.message };
  const startsOn = await tabStartsOn(spoke);
  const invoices = ((data ?? []) as Invoice[]).map((i) => ({ ...i, on_tab: !!startsOn && i.period_month >= startsOn }));
  if (invoices.some((i) => !i.currency))
    return {
      ok: false,
      error: "Invoices need 0015_invoice_currency.sql applied to the vellon-ops hub.",
    };
  return { ok: true, data: invoices };
}

// Generate/refresh DRAFT cash invoices for a month from live mgcj data.
// Never overwrites an invoice already marked sent/paid (those are locked).
export async function generateInvoices(
  slug: string,
  input: {
  month: string; // 'YYYY-MM'
  },
): Promise<{ ok: true; data: Invoice[] } | { ok: false; error: string }> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  // The hub is ONE Supabase project across local/Preview/Production, so these
  // rows land in the same table production bills from, regardless of spoke.
  // Dev mgcj is a restored copy full of real-looking rides — ungated, this
  // generates real invoices from fake data.
  try {
    assertHubWritable(spoke, "Generating invoices");
  } catch (e) {
    const b = blocked(e);
    if (b) return b;
    throw e;
  }
  const computed = await computeInvoiceRows(spoke, input.month);
  if (!computed.ok) return computed;
  const { first } = computed;

  // Existing invoices for the month — skip regenerating locked (sent/paid) ones.
  const { data: existing } = await supabaseAdmin
    .from("invoices")
    .select("company_id, status")
    .eq("project_slug", spoke.slug)
    .eq("period_month", first);
  const locked = new Set(
    (existing ?? [])
      .filter((i) => i.status === "sent" || i.status === "paid")
      .map((i) => i.company_id),
  );

  const generatedAt = new Date().toISOString();
  const toUpsert = computed.rows
    .filter((r) => !locked.has(r.company_id))
    .map((r) => ({
      ...r,
      status: "draft",
      generated_by: owner.id,
      generated_at: generatedAt,
    }));

  if (toUpsert.length > 0) {
    const { error } = await supabaseAdmin
      .from("invoices")
      .upsert(toUpsert, { onConflict: "project_slug,company_id,period_month" });
    if (error) return { ok: false, error: error.message };
    await writeAudit({
      actorUserId: owner.id,
      projectSlug: spoke.slug,
      action: "invoices.generate",
      target: first,
      after: { month: input.month, count: toUpsert.length },
    });
  }

  return listInvoices(slug, { month: input.month });
}

// One company's document for a month, as the hub's `invoices` row carries it.
type ComputedInvoice = InvoicePdfRow & { project_slug: string };

// The month's documents, computed from live spoke data. Writes nothing. Shared
// by generateInvoices (which saves the rows) and previewInvoices (which never
// does), so a preview shows what the real button would produce.
//
// `allowMissingHstNumber` is for the preview alone: platform_settings is one
// row shared with production, so a dev spoke with the tax switch on cannot be
// made to pass the refusal below by typing a number in.
async function computeInvoiceRows(
  spoke: Spoke,
  month: string, // 'YYYY-MM'
  opts: { allowMissingHstNumber?: boolean } = {},
): Promise<
  { ok: true; first: string; rows: ComputedInvoice[] } | { ok: false; error: string }
> {
  const { start, next, first } = monthBounds(month);

  let rows: RevRow[];
  try {
    rows = await fetchRevRows(spoke, start, next);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }

  // Fees per company for the month, cash and card apart (the RPC already
  // groups by month/method, but sum defensively in case of any boundary
  // duplication). Cash is what the invoice bills; card was collected through
  // Stripe at capture and is only stated.
  // bookingFee/bookingRides: cash only (0 on card rows), pre-tax; its tax is in `tax`.
  type Side = {
    fares: number; fee: number; tax: number; rides: number;
    bookingFee: number; bookingRides: number;
  };
  // Account (rides billed to a business account) is payable like cash: Vellon
  // collected nothing, and the whole booking fee is Vellon's.
  const perCompany = new Map<
    string,
    { name: string; feePct: number; cash: Side; card: Side; account: Side }
  >();
  // One document, one currency. A company's country is locked once it has a ride
  // (mgcj 20261224010000), so two in a month means something is wrong: refuse.
  const currencyBy = new Map<string, string>();
  const mixed = (companyId: string, name: string, currency: string): string | null => {
    const known = currencyBy.get(companyId);
    if (known && known !== currency)
      return `${name} has rides in both ${known} and ${currency} this month; one invoice cannot carry two currencies.`;
    currencyBy.set(companyId, currency);
    return null;
  };
  const emptySide = (): Side => ({ fares: 0, fee: 0, tax: 0, rides: 0, bookingFee: 0, bookingRides: 0 });
  for (const r of rows) {
    const side =
      r.payment_method === "cash" ? "cash"
      : r.payment_method === "card" ? "card"
      : r.payment_method === "account" ? "account"
      : null;
    if (!side) {
      // A method this generator does not know would otherwise vanish from the
      // invoice silently, which is how account rides went missing (#41).
      return { ok: false, error: `Unknown payment method "${r.payment_method}" on ${r.company_name}'s rides; the invoice cannot be computed.` };
    }
    const clash = mixed(r.company_id, r.company_name, r.currency);
    if (clash) return { ok: false, error: clash };
    const e =
      perCompany.get(r.company_id) ??
      {
        name: r.company_name,
        feePct: r.fee_percent,
        cash: emptySide(),
        card: emptySide(),
        account: emptySide(),
      };
    e[side].fares += r.fares_total;
    e[side].fee += r.fee_total;
    e[side].tax += r.fee_tax_total;
    e[side].rides += r.ride_count;
    e[side].bookingFee += r.booking_fee_total;
    e[side].bookingRides += r.booking_fee_rides;
    if (side === "cash") e.feePct = r.fee_percent;
    e.name = r.company_name;
    perCompany.set(r.company_id, e);
  }

  // Stripe's fee on business statements charged by card this month, given back
  // (mgcj 20261201050000). A spoke without the function has none. A charge
  // whose fee isn't read yet would under-credit the company: refuse instead.
  // The booking fees are tax-inclusive, so the credit is too: `amount` is its
  // pre-tax part (off Vellon's fee) and `tax` the GST/HST in it (off the tax
  // line). No tax is charged on money that went to Stripe (mgcj 20261201060000).
  const credits = new Map<string, { amount: number; tax: number; count: number }>();
  {
    const { data: cr, error: crErr } = await spokeSupabase(spoke)
      .rpc("ops_statement_card_credits", { p_from: start, p_to: next });
    if (crErr && !isMissingSchema(crErr)) return { ok: false, error: crErr.message };
    const missing = (cr ?? []).reduce((n: number, r: { missing: number }) => n + Number(r.missing), 0);
    if (missing > 0) {
      return {
        ok: false,
        error: `Stripe's fee on ${missing} business statement charge${missing === 1 ? "" : "s"} this month hasn't been read yet, ` +
          "so the card processing credit would be short. It is read on the next scheduled tick; try again in a few minutes.",
      };
    }
    for (const r of (cr ?? []) as {
      company_id: string; statements: number; credit_total: number; credit_tax_total: number | null;
      currency: string;
    }[]) {
      const total = round2(Number(r.credit_total));
      if (!(total > 0)) continue;
      let clash: string | null;
      try {
        clash = mixed(r.company_id, perCompany.get(r.company_id)?.name ?? "A company", rowCurrency(r.currency));
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
      if (clash) return { ok: false, error: clash };
      const tax = round2(Number(r.credit_tax_total ?? 0));
      credits.set(r.company_id, { amount: round2(total - tax), tax, count: Number(r.statements) });
    }
  }

  // ── The tab decides what is payable ───────────────────────────────────
  // From the tab's first month on, cash rides, account rides and the card
  // processing credit come from its lines, in whole cents, so the invoice and the
  // tab cannot disagree. ops_revenue still supplies the card section, which is
  // only stated. An earlier month (or a spoke without the tab) keeps the sums above.
  const corrections = new Map<string, { amount: number; tax: number; count: number }>();
  let tab: TabInvoice[] | null;
  try {
    tab = await tabRpc<TabInvoice[] | null>(spoke, "company_fee_invoice", { p_month: first });
  } catch (e) {
    if (!(e instanceof TabNotInstalled)) return { ok: false, error: (e as Error).message };
    tab = null;
  }
  if (tab) {
    for (const e of perCompany.values()) {
      e.cash = emptySide();
      e.account = emptySide();
    }
    credits.clear();
    const side = (s: TabInvoice["account"]): Side => ({
      fares: s.fares / 100, fee: s.fee / 100, tax: s.tax / 100, rides: s.rides,
      bookingFee: s.booking / 100, bookingRides: s.booking_rides,
    });
    for (const t of tab) {
      const clash = mixed(t.company_id, t.company_name, t.currency);
      if (clash) return { ok: false, error: clash };
      const e = perCompany.get(t.company_id) ?? {
        name: t.company_name, feePct: 0, cash: emptySide(), card: emptySide(), account: emptySide(),
      };
      e.cash = side(t.cash);
      e.account = side(t.account);
      if (t.cash.rides > 0) e.feePct = t.cash.percent;
      perCompany.set(t.company_id, e);
      if (t.credit.count > 0)
        credits.set(t.company_id, { amount: t.credit.amount / 100, tax: t.credit.tax / 100, count: t.credit.count });
      if (t.correction.count > 0)
        corrections.set(t.company_id, {
          amount: t.correction.amount / 100, tax: t.correction.tax / 100, count: t.correction.count,
        });
    }
  }

  // Fees returned during the month. A company with a return and no rides this
  // month still gets a document: the return is what it needs to adjust its
  // input tax credit by.
  let returns: FeeReturn[];
  try {
    returns = await fetchFeeReturns(spoke, start, next);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  for (const f of returns) {
    const clash = mixed(f.companyId, f.companyName, f.currency);
    if (clash) return { ok: false, error: clash };
  }
  const returnedBy = new Map(returns.map((f) => [f.companyId, f]));

  // Charged cancellation fees in the month (mgcj ops_fee_breakdown, company's
  // month of the cancellation). A spoke without the report has none to show.
  let breakdown: FeeBreakdownRow[] | null;
  try {
    breakdown = await fetchFeeBreakdown(spoke, start, next);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const cancelsBy = new Map<string, { name: string; fee: number; tax: number; count: number }>();
  for (const b of breakdown ?? []) {
    if (b.cancels <= 0 || b.month !== first) continue;
    const clash = mixed(b.company_id, b.company_name, b.currency);
    if (clash) return { ok: false, error: clash };
    const c = cancelsBy.get(b.company_id) ?? { name: b.company_name, fee: 0, tax: 0, count: 0 };
    c.fee += b.cancel_fee;
    c.tax += b.cancel_fee_tax;
    c.count += b.cancels;
    cancelsBy.set(b.company_id, c);
  }

  const unseen = [...new Set([
    ...returns.map((f) => f.companyId),
    ...credits.keys(),
    ...cancelsBy.keys(),
  ])].filter((id) => !perCompany.has(id));
  if (unseen.length > 0) {
    const { data: cs, error: cErr } = await spokeSupabase(spoke)
      .from("companies")
      .select("id, name, platform_fee_percent")
      .in("id", unseen);
    if (cErr) return { ok: false, error: cErr.message };
    for (const c of cs ?? []) {
      perCompany.set(c.id, {
        name: c.name ?? returnedBy.get(c.id)?.companyName ?? cancelsBy.get(c.id)?.name ?? "Unknown company",
        feePct: Number(c.platform_fee_percent ?? 0),
        cash: emptySide(),
        card: emptySide(),
        account: emptySide(),
      });
    }
  }

  // ── Tax on the fee ────────────────────────────────────────────────────
  //
  // WHETHER and HOW MUCH is decided on the spoke, per ride (mgcj
  // 20261013000000): platform_fee_tax is the one switch card capture and this
  // generator both read, and ops_revenue returns the per-ride tax already
  // summed. Nothing is multiplied here — with a registration date inside the
  // month only some rides carry tax, and round(fee x rate) would tax them all.
  //
  // platform_settings.hst_number is only the NUMBER PRINTED. So tax with no
  // number is refused rather than issued: a tax line without the supplier's
  // registration number is not a document the company can claim from.
  const settingsRes = await getPlatformSettings();
  if (!settingsRes.ok) return { ok: false, error: settingsRes.error };
  const anyTax =
    [...perCompany.values()].some((e) => e.cash.tax > 0 || e.card.tax > 0 || e.account.tax > 0) ||
    returns.some((f) => f.tax > 0) ||
    [...credits.values()].some((c) => c.tax > 0) ||
    [...corrections.values()].some((c) => c.tax !== 0) ||
    [...cancelsBy.values()].some((c) => c.tax > 0);
  if (anyTax && !settingsRes.data.hstNumber && !opts.allowMissingHstNumber) {
    return {
      ok: false,
      error:
        "Fee tax was charged on rides this month, but Vellon's GST/HST number is " +
        "empty. Enter it under Configuration, then generate again.",
    };
  }

  // Label and nominal rate, for the document's tax line. The recipient's: a
  // B2B service is rated at the customer's place of supply. Snapshotted onto
  // the row so the PDF never reads it live.
  const taxByCompany = new Map<string, { label: string; ratePercent: number }>();
  if (anyTax) {
    const mgcj = spokeSupabase(spoke);
    const { data: taxRows, error: taxErr } = await mgcj
      .from("companies")
      .select("id, tax_label, tax_rate_percent")
      .in("id", [...perCompany.keys()]);
    if (taxErr) return { ok: false, error: taxErr.message };
    for (const r of taxRows ?? []) {
      const rate = Number(r.tax_rate_percent);
      if (!(rate > 0)) continue;
      taxByCompany.set(r.id, { label: r.tax_label || "HST", ratePercent: rate });
    }
  }

  // Deterministic — same company/month always yields the same number, so
  // regenerating a draft never reassigns it.
  const yyyymm = first.slice(0, 4) + first.slice(5, 7);
  const invoiceNumber = (companyId: string) =>
    `INV-${yyyymm}-${companyId.slice(0, 6)}`;

  const out: ComputedInvoice[] = [...perCompany.entries()]
    .filter(
      ([companyId, e]) =>
        e.cash.fares > 0 || e.card.fares > 0 || e.account.fares > 0 || returnedBy.has(companyId)
        || credits.has(companyId) || cancelsBy.has(companyId) || corrections.has(companyId),
    )
    .map(([companyId, e]) => {
      const bookingFee = round2(e.cash.bookingFee);
      const accountFee = round2(e.account.fee);
      const accountBookingFee = round2(e.account.bookingFee);
      const credit = credits.get(companyId);
      const corr = corrections.get(companyId);
      // Everything payable on this document, pre-tax: cash and account, less
      // the card processing credit's pre-tax part (what went to Stripe was
      // never Vellon's income).
      const fee = round2(
        round2(e.cash.fee) + bookingFee + accountFee + accountBookingFee - (credit?.amount ?? 0)
          + (corr?.amount ?? 0),
      );
      // One payable tax line, covering cash and account alike, less the tax
      // inside the credit. Negative only on a credit-only month (a credit note).
      const cashTax = round2(e.cash.tax + e.account.tax - (credit?.tax ?? 0) + (corr?.tax ?? 0));
      const cardTax = round2(e.card.tax);
      const ret = returnedBy.get(companyId);
      const cxl = cancelsBy.get(companyId);
      const taxed =
        cashTax !== 0 || (credit?.tax ?? 0) > 0 || (corr?.tax ?? 0) !== 0 || cardTax > 0 || (ret?.tax ?? 0) > 0 || (cxl?.tax ?? 0) > 0;
      const t = taxed ? taxByCompany.get(companyId) : undefined;
      return {
        project_slug: spoke.slug,
        company_id: companyId,
        company_name: e.name,
        // Set by whichever source put the company on this list.
        currency: currencyBy.get(companyId)!,
        period_month: first,
        cash_fares_total: round2(e.cash.fares),
        fee_percent: e.feePct,
        // Sourced from the RPC's own per-ride fee_total (frozen per-ride rate),
        // never re-derived from fares*feePct — a mid-period rate change means
        // feePct is only a blended display value, not something the dollar
        // amount can be recomputed from.
        // Stays the cash FEE alone (percentage + booking fees, pre-tax) — the
        // revenue rollup sums this column as revenue. The payable figure is
        // total_due.
        amount_due: fee,
        cash_booking_fee_total: bookingFee > 0 ? bookingFee : null,
        cash_booking_fee_count: e.cash.bookingRides > 0 ? e.cash.bookingRides : null,
        account_fares_total: e.account.rides > 0 ? round2(e.account.fares) : null,
        account_ride_count: e.account.rides > 0 ? e.account.rides : null,
        account_fee_total: e.account.rides > 0 ? accountFee : null,
        account_booking_fee_total: accountBookingFee > 0 ? accountBookingFee : null,
        account_booking_fee_count: e.account.bookingRides > 0 ? e.account.bookingRides : null,
        account_card_processing_credit: credit ? credit.amount : null,
        account_card_processing_count: credit ? credit.count : null,
        correction_total: corr ? round2(corr.amount) : null,
        correction_count: corr ? corr.count : null,
        // The label/rate print beside whichever section carries tax. The
        // company's current rate if it is readable, else a bare "Tax" line:
        // the AMOUNT is what was actually charged either way.
        tax_label: taxed ? (t?.label ?? "Tax") : null,
        tax_rate_percent: taxed ? (t?.ratePercent ?? null) : null,
        tax_amount: cashTax !== 0 ? cashTax : null,
        total_due: round2(fee + cashTax),
        ride_count: e.cash.rides,
        card_fares_total: round2(e.card.fares),
        card_fee_total: round2(e.card.fee),
        card_tax_amount: cardTax > 0 ? cardTax : null,
        card_ride_count: e.card.rides,
        card_fee_returned: ret ? round2(ret.fee) : null,
        card_tax_returned: ret && ret.tax > 0 ? round2(ret.tax) : null,
        card_fee_return_count: ret ? ret.count : null,
        card_cancel_fee_total: cxl ? round2(cxl.fee) : null,
        card_cancel_fee_tax: cxl && cxl.tax > 0 ? round2(cxl.tax) : null,
        card_cancel_count: cxl ? cxl.count : null,
        invoice_number: invoiceNumber(companyId),
      };
    });

  // The last word: what is due must be the tab's own total, to the cent.
  for (const t of tab ?? []) {
    const due = out.find((r) => r.company_id === t.company_id)?.total_due ?? 0;
    if (Math.round(due * 100) !== t.total)
      return {
        ok: false,
        error: `${t.company_name}: the invoice comes to ${due.toFixed(2)} but the tab says ${(t.total / 100).toFixed(2)}. Nothing was generated.`,
      };
  }

  return { ok: true, first, rows: out };
}

// Closes the invoice's month on the tab, or says why it cannot go out.
async function closeInvoiceMonth(
  spoke: Spoke,
  invoiceId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { data, error } = await supabaseAdmin
    .from("invoices")
    .select("company_id, period_month, amount_due, total_due")
    .eq("id", invoiceId)
    .eq("project_slug", spoke.slug)
    .maybeSingle();
  if (error) return { ok: false, error: error.message };
  if (!data) return { ok: false, error: "Invoice not found." };
  return closeTabMonth(spoke, {
    company_id: data.company_id,
    period_month: data.period_month,
    due: Number(data.total_due ?? data.amount_due),
  });
}

export async function updateInvoiceStatus(
  slug: string,
  input: {
  id: string;
  status: "draft" | "sent" | "paid" | "void";
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    assertHubWritable(spoke, "Changing an invoice's status");
  } catch (e) {
    const b = blocked(e);
    if (b) return b;
    throw e;
  }
  if (input.status === "paid") {
    const [startsOn, { data: inv }] = await Promise.all([
      tabStartsOn(spoke),
      supabaseAdmin.from("invoices").select("period_month").eq("id", input.id).maybeSingle(),
    ]);
    if (startsOn && inv && inv.period_month >= startsOn)
      return { ok: false, error: "Record the payment on the tab. The invoice is then marked paid by itself." };
  }
  // Marking one sent or paid by hand is sending it: the month closes the same way.
  if (input.status === "sent" || input.status === "paid") {
    const closed = await closeInvoiceMonth(spoke, input.id);
    if (!closed.ok) return closed;
  }
  const patch: Record<string, unknown> = { status: input.status };
  if (input.status === "sent") patch.sent_at = new Date().toISOString();
  if (input.status === "paid") patch.paid_at = new Date().toISOString();

  const { error } = await supabaseAdmin
    .from("invoices")
    .update(patch)
    .eq("id", input.id);
  if (error) return { ok: false, error: error.message };

  await writeAudit({
    actorUserId: owner.id,
    projectSlug: spoke.slug,
    action: "invoice.status",
    target: input.id,
    after: { status: input.status },
  });
  return { ok: true };
}

type BuiltInvoicePdf = {
  pdfBytes: Uint8Array;
  pdfPath: string;
  invoiceNumber: string;
  companyName: string;
  currency: string;
  periodLabel: string;
  cashFaresTotal: number;
  feePercent: number;
  rideCount: number;
  /** The fee alone. `totalDue` is what the company owes. */
  amountDue: number;
  /** Booking fees inside amountDue. NULL = none. */
  bookingFees: { amount: number; rideCount: number } | null;
  /** Rides billed to business accounts, inside amountDue. NULL = none. */
  account: InvoiceAccountSection | null;
  /** Stripe's fee on business statements charged by card, given back. NULL = none. */
  processingCredit: { amount: number; count: number } | null;
  /** Corrections made on the tab, signed, pre-tax, inside amountDue. NULL = none. */
  corrections: { amount: number; count: number } | null;
  tax: InvoiceTaxLine | null;
  totalDue: number;
  paymentInstructions: string | null;
  mailingAddress: string | null;
  billingEmail: string | null;
};

// Shared by sendInvoice and previewInvoicePdf: builds the PDF from current
// invoice/company/platform-settings data, uploads it (upsert — regenerating
// is always safe, drafts can still change up until sent/paid locks them), and
// stamps pdf_path. Deliberately doesn't require a billing_email — Preview and
// the manual-delivery path both need to work for companies that don't have
// one yet.
async function buildAndStoreInvoicePdf(
  spoke: Spoke,
  invoiceId: string,
): Promise<{ ok: true; data: BuiltInvoicePdf } | { ok: false; error: string }> {
  const { data: invoice, error: invErr } = await supabaseAdmin
    .from("invoices")
    .select(
      "id, company_id, company_name, currency, period_month, cash_fares_total, fee_percent, ride_count, amount_due, invoice_number, tax_label, tax_rate_percent, tax_amount, total_due, card_fares_total, card_fee_total, card_tax_amount, card_ride_count, card_fee_returned, card_tax_returned, card_fee_return_count, card_cancel_fee_total, card_cancel_fee_tax, card_cancel_count, cash_booking_fee_total, cash_booking_fee_count, account_fares_total, account_ride_count, account_fee_total, account_booking_fee_total, account_booking_fee_count, account_card_processing_credit, account_card_processing_count, correction_total, correction_count",
    )
    .eq("id", invoiceId)
    .maybeSingle();
  if (invErr) return { ok: false, error: invErr.message };
  if (!invoice) return { ok: false, error: "Invoice not found." };

  const rendered = await renderInvoicePdf(spoke, invoice);
  if (!rendered.ok) return rendered;
  const { pdfBytes } = rendered.data;

  // Namespaced by spoke. Dev mgcj is a RESTORED COPY of prod, so company UUIDs
  // are identical across the two — with a hardcoded "mgcj/" prefix and
  // upsert:true below, a dev-spoke PDF silently overwrote the prod invoice
  // PDF for the same company and month.
  const pdfPath = `${spoke.slug}/${invoice.company_id}/${invoice.period_month}.pdf`;
  const { error: uploadErr } = await supabaseAdmin.storage
    .from("invoices")
    .upload(pdfPath, Buffer.from(pdfBytes), {
      contentType: "application/pdf",
      upsert: true,
    });
  if (uploadErr) return { ok: false, error: uploadErr.message };

  const { error: updateErr } = await supabaseAdmin
    .from("invoices")
    .update({ pdf_path: pdfPath })
    .eq("id", invoiceId);
  if (updateErr) return { ok: false, error: updateErr.message };

  return { ok: true, data: { ...rendered.data, pdfPath } };
}

// The columns of an `invoices` row the PDF is drawn from. A saved row has an
// id; one computed for a preview does not.
type InvoicePdfRow = Pick<
  Invoice,
  | "company_id"
  | "company_name"
  | "currency"
  | "period_month"
  | "cash_fares_total"
  | "fee_percent"
  | "ride_count"
  | "amount_due"
  | "invoice_number"
  | "tax_label"
  | "tax_rate_percent"
  | "tax_amount"
  | "total_due"
  | "card_fares_total"
  | "card_fee_total"
  | "card_tax_amount"
  | "card_ride_count"
  | "card_fee_returned"
  | "card_tax_returned"
  | "card_fee_return_count"
  | "card_cancel_fee_total"
  | "card_cancel_fee_tax"
  | "card_cancel_count"
  | "cash_booking_fee_total"
  | "cash_booking_fee_count"
  | "account_fares_total"
  | "account_ride_count"
  | "account_fee_total"
  | "account_booking_fee_total"
  | "account_booking_fee_count"
  | "account_card_processing_credit"
  | "account_card_processing_count"
  | "correction_total"
  | "correction_count"
> & { id?: string };

// Row -> PDF bytes. Reads the company's billing details and platform settings;
// writes nothing. `preview` is the banner text of an unsaved preview.
async function renderInvoicePdf(
  spoke: Spoke,
  invoice: InvoicePdfRow,
  preview?: string,
): Promise<
  { ok: true; data: Omit<BuiltInvoicePdf, "pdfPath"> } | { ok: false; error: string }
> {
  const mgcj = spokeSupabase(spoke);
  const { data: company, error: companyErr } = await mgcj
    .from("companies")
    .select("billing_email, billing_address")
    .eq("id", invoice.company_id)
    .maybeSingle();
  if (companyErr) return { ok: false, error: companyErr.message };

  const settingsRes = await getPlatformSettings();
  if (!settingsRes.ok) return { ok: false, error: settingsRes.error };

  const periodLabel = new Date(invoice.period_month + "T00:00:00Z").toLocaleDateString(
    "en-CA",
    { month: "long", year: "numeric", timeZone: "UTC" },
  );
  const issueDate = new Date().toLocaleDateString("en-CA", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const savedNumber =
    invoice.invoice_number ?? `INV-${(invoice.id ?? "").slice(0, 8).toUpperCase()}`;
  // Dev is a restored copy of prod, so the same company and month yield the
  // same number there. A preview must not carry a real invoice's number.
  const invoiceNumber = preview ? `PREVIEW-${savedNumber}` : savedNumber;

  // Read off the INVOICE ROW, never live off the company: an issued tax
  // document must not be rewritten by a later rate change. A NULL rate means
  // no tax line was charged — which is every invoice generated before
  // 0008_invoice_tax.sql, and every one generated while Vellon is unregistered.
  // NULL total_due therefore reads as amount_due, never as 0.
  //
  // The label and rate describe the tax; each section has its own amount
  // (cash payable, card already collected). The rate can be NULL beside a real
  // amount (company rate unreadable at generation) — the line then prints
  // without a percentage.
  const taxMeta =
    invoice.tax_label != null
      ? {
          label: invoice.tax_label,
          ratePercent:
            invoice.tax_rate_percent == null ? null : Number(invoice.tax_rate_percent),
        }
      : null;
  const cashTaxAmount = invoice.tax_amount != null ? Number(invoice.tax_amount) : 0;
  // != 0, not > 0: a month with only a card processing credit is a credit note.
  const tax =
    taxMeta && cashTaxAmount !== 0 ? { ...taxMeta, amount: cashTaxAmount } : null;
  const cardRides = invoice.card_ride_count ?? 0;
  const returnCount = invoice.card_fee_return_count ?? 0;
  const cancelCount = invoice.card_cancel_count ?? 0;
  const card =
    cardRides > 0 || returnCount > 0 || cancelCount > 0
      ? {
          faresTotal: Number(invoice.card_fares_total ?? 0),
          rideCount: cardRides,
          fee: Number(invoice.card_fee_total ?? 0),
          tax:
            taxMeta && invoice.card_tax_amount != null && Number(invoice.card_tax_amount) > 0
              ? { ...taxMeta, amount: Number(invoice.card_tax_amount) }
              : null,
          returned:
            returnCount > 0
              ? {
                  rideCount: returnCount,
                  fee: Number(invoice.card_fee_returned ?? 0),
                  tax:
                    taxMeta && invoice.card_tax_returned != null && Number(invoice.card_tax_returned) > 0
                      ? { ...taxMeta, amount: Number(invoice.card_tax_returned) }
                      : null,
                }
              : null,
          cancellations:
            cancelCount > 0
              ? {
                  count: cancelCount,
                  fee: Number(invoice.card_cancel_fee_total ?? 0),
                  tax:
                    taxMeta && invoice.card_cancel_fee_tax != null && Number(invoice.card_cancel_fee_tax) > 0
                      ? { ...taxMeta, amount: Number(invoice.card_cancel_fee_tax) }
                      : null,
                }
              : null,
        }
      : null;
  const totalDue =
    invoice.total_due != null ? Number(invoice.total_due) : Number(invoice.amount_due);
  const bookingFeeTotal = Number(invoice.cash_booking_fee_total ?? 0);
  const bookingFees =
    bookingFeeTotal > 0
      ? { amount: bookingFeeTotal, rideCount: invoice.cash_booking_fee_count ?? 0 }
      : null;
  const accountRides = invoice.account_ride_count ?? 0;
  const accountBookingFee = Number(invoice.account_booking_fee_total ?? 0);
  const account: InvoiceAccountSection | null =
    accountRides > 0
      ? {
          faresTotal: Number(invoice.account_fares_total ?? 0),
          rideCount: accountRides,
          fee: Number(invoice.account_fee_total ?? 0),
          bookingFees:
            accountBookingFee > 0
              ? { amount: accountBookingFee, rideCount: invoice.account_booking_fee_count ?? 0 }
              : null,
        }
      : null;
  const creditAmount = Number(invoice.account_card_processing_credit ?? 0);
  const processingCredit =
    creditAmount > 0 ? { amount: creditAmount, count: invoice.account_card_processing_count ?? 0 } : null;

  const correctionCount = invoice.correction_count ?? 0;
  const corrections =
    correctionCount > 0 ? { amount: Number(invoice.correction_total ?? 0), count: correctionCount } : null;

  // Vellon's payment instructions are Canadian (Interac e-Transfer). How a
  // foreign company pays is not decided, so its document says nothing.
  const paymentInstructions =
    invoice.currency === "CAD" ? settingsRes.data.paymentInstructions : null;

  const pdfBytes = await buildInvoicePdf({
    currency: invoice.currency,
    invoiceNumber,
    periodLabel,
    issueDate,
    companyName: invoice.company_name,
    billingAddress: company?.billing_address ?? null,
    billingEmail: company?.billing_email ?? null,
    cashFaresTotal: Number(invoice.cash_fares_total),
    feePercent: Number(invoice.fee_percent),
    rideCount: invoice.ride_count,
    amountDue: Number(invoice.amount_due),
    bookingFees,
    account,
    processingCredit,
    corrections,
    tax,
    card,
    totalDue,
    vellon: { ...settingsRes.data, paymentInstructions },
    preview: preview ?? null,
  });

  return {
    ok: true,
    data: {
      pdfBytes,
      invoiceNumber,
      companyName: invoice.company_name,
      currency: invoice.currency,
      periodLabel,
      cashFaresTotal: Number(invoice.cash_fares_total),
      feePercent: Number(invoice.fee_percent),
      rideCount: invoice.ride_count,
      amountDue: Number(invoice.amount_due),
      bookingFees,
      account,
      processingCredit,
      corrections,
      tax,
      totalDue,
      paymentInstructions,
      mailingAddress: settingsRes.data.mailingAddress,
      billingEmail: company?.billing_email ?? null,
    },
  };
}

// Generate/refresh the PDF and return a signed download URL — used for the
// "Preview / Download PDF" button, before or instead of sending. Same builder
// sendInvoice uses, just without emailing or touching status.
export async function previewInvoicePdf(
  slug: string,
  input: {
  id: string;
  },
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  const built = await buildAndStoreInvoicePdf(spoke, input.id);
  if (!built.ok) return built;
  return getInvoicePdfUrl(slug, { pdfPath: built.data.pdfPath });
}

// What "Generate / refresh drafts" would produce for the month, rendered and
// handed straight back. Saves nothing: no `invoices` row, no stored PDF (that
// bucket is on the hub too), no email — which is why it needs no write gate
// and is the only way to see the document on a dev spoke. The bytes travel as
// base64 because there is nowhere to sign a URL for.
export async function previewInvoices(
  slug: string,
  input: {
  month: string; // 'YYYY-MM'
  },
): Promise<
  | { ok: true; data: { companyName: string; invoiceNumber: string; pdfBase64: string }[] }
  | { ok: false; error: string }
> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  const computed = await computeInvoiceRows(spoke, input.month, {
    allowMissingHstNumber: true,
  });
  if (!computed.ok) return computed;

  const banner = `PREVIEW — not an invoice — ${spoke.slug} (${spoke.environment}) data, nothing saved`;
  const out: { companyName: string; invoiceNumber: string; pdfBase64: string }[] = [];
  for (const row of computed.rows) {
    const rendered = await renderInvoicePdf(spoke, row, banner);
    if (!rendered.ok) return rendered;
    out.push({
      companyName: rendered.data.companyName,
      invoiceNumber: rendered.data.invoiceNumber,
      pdfBase64: Buffer.from(rendered.data.pdfBytes).toString("base64"),
    });
  }
  return { ok: true, data: out };
}

// Generate the PDF and email it to the company's billing contact, then flip
// the invoice to sent.
export async function sendInvoice(
  slug: string,
  input: {
  id: string;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  // RESEND_API_KEY is the LIVE key in every environment and Resend has no test
  // mode, so this gate is the only thing between a dev spoke and a real
  // invoice landing in a real company's inbox. It also flips the invoice to
  // `sent`, which locks it — a hub write in its own right.
  try {
    assertEmailAllowed(spoke, "Sending an invoice");
    assertHubWritable(spoke, "Sending an invoice");
  } catch (e) {
    const b = blocked(e);
    if (b) return b;
    throw e;
  }

  // A foreign company has no way to pay an invoice yet, so none is sent. Lift
  // this together with the collection method (company-fee-collection design).
  const { data: head, error: headErr } = await supabaseAdmin
    .from("invoices")
    .select("currency")
    .eq("id", input.id)
    .maybeSingle();
  if (headErr) return { ok: false, error: headErr.message };
  if (!head) return { ok: false, error: "Invoice not found." };
  if (head.currency !== "CAD")
    return {
      ok: false,
      error: `This invoice is in ${head.currency}. Sending is blocked until there is a way for a company outside Canada to pay it. You can still preview it.`,
    };

  const built = await buildAndStoreInvoicePdf(spoke, input.id);
  if (!built.ok) return built;
  const {
    pdfBytes,
    pdfPath,
    invoiceNumber,
    companyName,
    currency,
    periodLabel,
    cashFaresTotal,
    feePercent,
    rideCount,
    amountDue,
    bookingFees,
    account,
    processingCredit,
    corrections,
    tax,
    totalDue,
    paymentInstructions,
    mailingAddress,
    billingEmail,
  } = built.data;

  if (!billingEmail) {
    return {
      ok: false,
      error:
        "Add a billing email for this company first (Companies → Edit) — or use Preview / Download PDF to send it manually.",
    };
  }

  // Last thing before the email: after this the month can take no more lines. If
  // the email then fails, sending again is safe; nothing can have changed.
  const closed = await closeInvoiceMonth(spoke, input.id);
  if (!closed.ok) return closed;

  const base64Pdf = Buffer.from(pdfBytes).toString("base64");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: RESEND_FROM_ADDRESS,
      to: billingEmail,
      // The headline figure is what they owe (fee + tax), matching the PDF's
      // "Amount due". amountDue alone would understate it on a taxed invoice.
      subject: `Your Vellon platform fee invoice for ${periodLabel} — ${documentMoney(currency)(totalDue)} due`,
      html: buildInvoiceEmailHtml({
        currency,
        companyName,
        invoiceNumber,
        periodLabel,
        amountDue,
        bookingFees,
        account,
        processingCredit,
        corrections,
        tax,
        totalDue,
        cashFaresTotal,
        feePercent,
        rideCount,
        paymentInstructions,
        mailingAddress,
      }),
      attachments: [
        { filename: `${invoiceNumber}.pdf`, content: base64Pdf, content_type: "application/pdf" },
      ],
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    return { ok: false, error: `Resend error: ${errText}` };
  }

  const { error: updateErr } = await supabaseAdmin
    .from("invoices")
    .update({ status: "sent", sent_at: new Date().toISOString() })
    .eq("id", input.id);
  if (updateErr) return { ok: false, error: updateErr.message };

  await writeAudit({
    actorUserId: owner.id,
    projectSlug: spoke.slug,
    action: "invoice.send",
    target: input.id,
    after: { billing_email: billingEmail, pdf_path: pdfPath },
  });

  return { ok: true };
}

export async function getInvoicePdfUrl(
  slug: string,
  input: {
  pdfPath: string;
  },
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  const { data, error } = await supabaseAdmin.storage
    .from("invoices")
    .createSignedUrl(input.pdfPath, 60 * 10); // 10 min
  if (error || !data) return { ok: false, error: error?.message ?? "Could not sign URL." };
  return { ok: true, url: data.signedUrl };
}

// ── Dispute costs (hub DB, synced from Stripe) ──────────────────────
// See supabase/migrations/0006_dispute_costs.sql for the full rationale.
// Short version: a chargeback costs Vellon the $15 dispute fee plus the
// original processing fee Stripe never gives back — money that touches no
// ride's settlement math and was previously tracked nowhere.

const cents = (n: number) => round2(n / 100);

type StripeBalanceTxn = { fee?: number };
type StripeDispute = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  reason: string | null;
  created: number;
  payment_intent: string | { id: string } | null;
  charge: string | { id: string; balance_transaction?: string | StripeBalanceTxn } | null;
  balance_transactions?: StripeBalanceTxn[];
};

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  typeof v === "string" ? v : (v?.id ?? null);

// Stripe never reopens a closed dispute, so these are terminal.
const CLOSED_STATUSES = new Set(["won", "lost", "warning_closed", "charge_refunded"]);

// Pull Vellon's platform-account disputes, attribute them to companies via the
// mgcj connector, and upsert into the hub. Idempotent — safe to run repeatedly.
// Disputes already recorded as closed are skipped (frozen), so a re-sync only
// ever touches still-open ones.
export async function syncDisputeCosts(
  slug: string,
): Promise<
  { ok: true; synced: number; skipped: number } | { ok: false; error: string }
> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  // This is the exact write that put four sandbox disputes into the hub on
  // 2026-09-22, two of them closed and therefore frozen against any re-sync.
  try {
    assertHubWritable(spoke, "Syncing dispute costs");
  } catch (e) {
    const b = blocked(e);
    if (b) return b;
    throw e;
  }
  if (!spokeStripeConfigured(spoke)) {
    return { ok: false, error: "Stripe not configured (MGCJ_STRIPE_SECRET missing)." };
  }

  try {
    // Which disputes are already frozen — don't re-read or re-write those.
    const { data: frozenRows, error: frozenErr } = await supabaseAdmin
      .from("dispute_costs")
      .select("stripe_dispute_id")
      .eq("project_slug", spoke.slug)
      .eq("is_closed", true);
    if (frozenErr) {
      return { ok: false, error: missingDisputeMigrationMsg(frozenErr) ?? frozenErr.message };
    }
    const frozen = new Set((frozenRows ?? []).map((r) => r.stripe_dispute_id));

    // Page through every dispute on the platform account.
    const disputes: StripeDispute[] = [];
    let startingAfter: string | null = null;
    for (let page = 0; page < 50; page++) {
      const qs = new URLSearchParams({ limit: "100" });
      qs.append("expand[]", "data.balance_transactions");
      qs.append("expand[]", "data.charge.balance_transaction");
      if (startingAfter) qs.set("starting_after", startingAfter);

      const res = await spokeStripeGet(spoke, `/disputes?${qs.toString()}`);
      if (res.error) return { ok: false, error: `Stripe: ${res.error.message}` };
      disputes.push(...(res.data as StripeDispute[]));
      if (!res.has_more || res.data.length === 0) break;
      startingAfter = res.data[res.data.length - 1].id;
    }

    const pending = disputes.filter((d) => !frozen.has(d.id));
    if (pending.length === 0) {
      return { ok: true, synced: 0, skipped: disputes.length };
    }

    // Attribute to a company: dispute → payment_intent → rides. This path is
    // used rather than rides.stripe_dispute_id because it doesn't depend on
    // mgcj's webhook having fired for this dispute.
    const piIds = pending.map((d) => idOf(d.payment_intent)).filter(Boolean) as string[];
    const rideByPi = new Map<string, { id: string; company_id: string | null }>();
    const companyNames = new Map<string, string>();

    if (piIds.length > 0) {
      const mgcj = spokeSupabase(spoke);
      const { data: rides, error: ridesErr } = await mgcj
        .from("rides")
        .select("id, company_id, stripe_payment_intent_id")
        .in("stripe_payment_intent_id", piIds);
      if (ridesErr) return { ok: false, error: `mgcj: ${ridesErr.message}` };

      for (const r of rides ?? []) {
        rideByPi.set(r.stripe_payment_intent_id, {
          id: r.id,
          company_id: r.company_id,
        });
      }

      const companyIds = [
        ...new Set((rides ?? []).map((r) => r.company_id).filter(Boolean)),
      ] as string[];
      if (companyIds.length > 0) {
        const { data: companies } = await mgcj
          .from("companies")
          .select("id, name")
          .in("id", companyIds);
        for (const c of companies ?? []) companyNames.set(c.id, c.name);
      }
    }

    const rows = pending.map((d) => {
      const piId = idOf(d.payment_intent);
      const ride = piId ? rideByPi.get(piId) : undefined;

      // Summed rather than hardcoded at $15 so an unexpected extra fee line
      // is picked up rather than silently dropped.
      const disputeFee = (d.balance_transactions ?? []).reduce(
        (sum, bt) => sum + (bt.fee ?? 0),
        0,
      );

      const chargeBt =
        typeof d.charge === "object" && typeof d.charge?.balance_transaction === "object"
          ? d.charge.balance_transaction
          : null;
      const processingFee = chargeBt?.fee ?? 0;

      const isWon = d.status === "won";
      // WINNING A DISPUTE DOES NOT REFUND THE $15. Verified 2026-07-21 by
      // forcing du_1TvT1p0... to 'won' (evidence[uncategorized_text]=
      // winning_evidence) and reading the resulting balance transactions:
      //
      //   txn_1TvT1q… adjustment  amount -2594  fee 1500  "Chargeback withdrawal"
      //   txn_1TvZ7N… adjustment  amount +2594  fee    0  "Chargeback reversal"
      //
      // The win returns the FARE and nothing else — the reversal carries
      // fee 0, and no dispute-fee-refund balance transaction is created
      // anywhere. Stripe's docs confirm this is policy, not a test-mode gap:
      // "For businesses outside Mexico, the fee for receiving a dispute is
      // non-refundable" / "we never return the dispute received fee."
      // (Only the separate dispute COUNTERED fee comes back on a win, and
      // this account isn't charged one.)
      //
      // So the dispute fee is summed, never zeroed on a win. The sum is also
      // race-proof: because the reversal's fee is 0, it evaluates to 1500
      // whether or not that second balance transaction has posted by the time
      // the status flips to 'won' and freezes the row.
      //
      // The PROCESSING fee is the one thing a win does neutralize — the
      // charge stands, so that $1.26 is just the ordinary cost of a completed
      // ride, already in the ride's settlement math rather than a dispute
      // cost. Open disputes count it: the money is out of the balance now,
      // and lost is the outcome if nothing changes.
      const netCost = disputeFee + (isWon ? 0 : processingFee);

      return {
        project_slug: spoke.slug,
        stripe_dispute_id: d.id,
        charge_id: idOf(d.charge),
        payment_intent_id: piId,
        company_id: ride?.company_id ?? null,
        company_name: ride?.company_id
          ? (companyNames.get(ride.company_id) ?? null)
          : null,
        ride_id: ride?.id ?? null,
        currency: d.currency,
        disputed_amount_cents: d.amount,
        dispute_fee_cents: disputeFee,
        processing_fee_cents: processingFee,
        net_cost_cents: netCost,
        status: d.status,
        reason: d.reason,
        is_closed: CLOSED_STATUSES.has(d.status),
        closed_at: CLOSED_STATUSES.has(d.status) ? new Date().toISOString() : null,
        opened_at: new Date(d.created * 1000).toISOString(),
        synced_at: new Date().toISOString(),
      };
    });

    const { error: upsertErr } = await supabaseAdmin
      .from("dispute_costs")
      .upsert(rows, { onConflict: "project_slug,stripe_dispute_id" });
    if (upsertErr) {
      return { ok: false, error: missingDisputeMigrationMsg(upsertErr) ?? upsertErr.message };
    }

    await writeAudit({
      actorUserId: owner.id,
      projectSlug: spoke.slug,
      action: "disputes.sync",
      target: "stripe",
      after: { synced: rows.length, skipped: disputes.length - rows.length },
    });

    return { ok: true, synced: rows.length, skipped: disputes.length - rows.length };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type DisputeCosts = {
  totals: {
    count: number;
    openCount: number;
    disputeFees: number;
    processingFees: number;
    netCost: number;
  };
  byCompany: {
    companyId: string | null;
    companyName: string;
    count: number;
    netCost: number;
  }[];
  recent: {
    id: string;
    disputeId: string;
    companyName: string | null;
    status: string;
    reason: string | null;
    disputedAmount: number;
    netCost: number;
    openedAt: string;
    isClosed: boolean;
  }[];
};

// Bucketed by opened_at — when the money actually left Vellon's balance.
export async function getDisputeCosts(
  slug: string,
  input: {
  fromISO: string;
  toISO: string;
  },
): Promise<{ ok: true; data: DisputeCosts } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);

  // Currency-scoped: totals below sum cents across rows, which would be
  // meaningless if a non-CAD dispute ever landed. Filtering rather than
  // converting keeps the number honest — a USD dispute would go uncounted and
  // visibly missing, not silently folded in at a 1:1 rate.
  const { data, error } = await supabaseAdmin
    .from("dispute_costs")
    .select("*")
    .eq("project_slug", spoke.slug)
    .eq("currency", "cad")
    .gte("opened_at", input.fromISO)
    .lt("opened_at", input.toISO)
    .order("opened_at", { ascending: false });
  if (error)
    return { ok: false, error: missingDisputeMigrationMsg(error) ?? error.message };

  const rows = data ?? [];
  const totals = {
    count: rows.length,
    openCount: rows.filter((r) => !r.is_closed).length,
    disputeFees: cents(rows.reduce((s, r) => s + r.dispute_fee_cents, 0)),
    processingFees: cents(rows.reduce((s, r) => s + r.processing_fee_cents, 0)),
    netCost: cents(rows.reduce((s, r) => s + r.net_cost_cents, 0)),
  };

  const byCompany = new Map<string, DisputeCosts["byCompany"][number]>();
  for (const r of rows) {
    const key = r.company_id ?? "unattributed";
    const e =
      byCompany.get(key) ??
      {
        companyId: r.company_id,
        companyName: r.company_name ?? "Unattributed",
        count: 0,
        netCost: 0,
      };
    e.count += 1;
    e.netCost = round2(e.netCost + r.net_cost_cents / 100);
    byCompany.set(key, e);
  }

  return {
    ok: true,
    data: {
      totals,
      byCompany: [...byCompany.values()].sort((a, b) => b.netCost - a.netCost),
      recent: rows.slice(0, 25).map((r) => ({
        id: r.id,
        disputeId: r.stripe_dispute_id,
        companyName: r.company_name,
        status: r.status,
        reason: r.reason,
        disputedAmount: cents(r.disputed_amount_cents),
        netCost: cents(r.net_cost_cents),
        openedAt: r.opened_at,
        isClosed: r.is_closed,
      })),
    },
  };
}

// ── Stranded settlements (live from mgcj) ───────────────────────────
// Two settlement_route states leave money in the wrong place, in OPPOSITE
// directions — kept apart deliberately, because netting them would hide both:
//
//   reversal_failed   — a driver/company was paid, then a dispute pulled the
//                       fare back off Vellon's balance and the clawback
//                       failed. Vellon is OUT that money. A real loss.
//   retransfer_failed — Vellon WON a dispute and owes the driver their share,
//                       but the re-send failed. Vellon is HOLDING money it
//                       owes. A liability, not a loss.
//   refund_review     — a refund was issued STRAIGHT IN STRIPE (bypassing the
//                       Refunds flow), so the webhook had no reason metadata and
//                       wouldn't guess a driver's fault. Needs Victor to decide
//                       and manually claw back (or absorb) the driver's payout.
//
// Deliberately NOT period-scoped, matching the reasoning on mgcj's Needs
// Attention list: these are outstanding todos, not historical stats. Resolved
// rows (settlement_resolved_at set by dispatch) drop off.
export type StrandedSettlements = {
  unrecovered: { count: number; amount: number }; // reversal_failed — loss
  owedToDrivers: { count: number; amount: number }; // retransfer_failed — liability
  refundReview: { count: number; amount: number }; // refund_review — needs a decision
  byCompany: {
    companyId: string;
    companyName: string;
    unrecovered: number;
    owedToDrivers: number;
    refundReview: number;
  }[];
};

export async function getStrandedSettlements(
  slug: string,
): Promise<
  { ok: true; data: StrandedSettlements } | { ok: false; error: string }
> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    const mgcj = spokeSupabase(spoke);
    const { data, error } = await mgcj
      .from("rides")
      .select("id, company_id, settlement_route, transfer_amount_cents, refunded_amount_cents")
      .in("settlement_route", ["reversal_failed", "retransfer_failed", "refund_review"])
      .is("settlement_resolved_at", null);
    if (error) throw new Error(error.message);

    const rows = data ?? [];
    const companyIds = [...new Set(rows.map((r) => r.company_id).filter(Boolean))];
    const names = new Map<string, string>();
    if (companyIds.length > 0) {
      const { data: companies } = await mgcj
        .from("companies")
        .select("id, name")
        .in("id", companyIds);
      for (const c of companies ?? []) names.set(c.id, c.name);
    }

    const out: StrandedSettlements = {
      unrecovered: { count: 0, amount: 0 },
      owedToDrivers: { count: 0, amount: 0 },
      refundReview: { count: 0, amount: 0 },
      byCompany: [],
    };
    const byCompany = new Map<string, StrandedSettlements["byCompany"][number]>();

    for (const r of rows) {
      const route = r.settlement_route;
      // For refund_review the money under review is the driver's payout capped at
      // the refund; for the two failed routes it's the whole transfer. Null
      // transfer_amount_cents (Stripe fee unreadable at capture) counts as zero —
      // understates rather than inventing a number.
      const transfer = (r.transfer_amount_cents ?? 0) / 100;
      const amount =
        route === "refund_review"
          ? Math.min(transfer, (r.refunded_amount_cents ?? 0) / 100)
          : transfer;

      const bucket =
        route === "reversal_failed"
          ? out.unrecovered
          : route === "retransfer_failed"
            ? out.owedToDrivers
            : out.refundReview;
      bucket.count += 1;
      bucket.amount = round2(bucket.amount + amount);

      const key = r.company_id ?? "unattributed";
      const e =
        byCompany.get(key) ??
        {
          companyId: key,
          companyName: names.get(key) ?? "Unattributed",
          unrecovered: 0,
          owedToDrivers: 0,
          refundReview: 0,
        };
      if (route === "reversal_failed") e.unrecovered = round2(e.unrecovered + amount);
      else if (route === "retransfer_failed") e.owedToDrivers = round2(e.owedToDrivers + amount);
      else e.refundReview = round2(e.refundReview + amount);
      byCompany.set(key, e);
    }

    out.byCompany = [...byCompany.values()].sort(
      (a, b) =>
        b.unrecovered + b.owedToDrivers + b.refundReview -
        (a.unrecovered + a.owedToDrivers + a.refundReview),
    );
    return { ok: true, data: out };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Refunds ──────────────────────────────────────────────────────────
// Vellon-issued refunds against a completed CARD ride, after Victor
// investigates a passenger complaint (there is no self-serve refund anywhere
// in the app/dashboard — this is the only refund surface). The REASON picks who
// absorbs the money:
//
//   driver_fault     -> the driver/company's transfer is clawed back, DRIVER-FIRST
//   platform_mistake -> Vellon absorbs it (no clawback)
//   goodwill         -> Vellon absorbs it (no clawback)
//
// This action only ISSUES the Stripe refund and stamps the decision as refund
// metadata. The transfer clawback itself is done by mgcj's stripe-webhook
// `charge.refunded` handler — the single place transfer reversals happen, same
// as disputes — which reads that metadata so it never races this write. So a
// driver_fault clawback completes a moment later via the webhook, not inline.
// See mgcj-app migration 20260729_ride_refund_fields.sql.

export type RefundReason = "driver_fault" | "platform_mistake" | "goodwill";

const REFUND_ABSORBED_BY: Record<RefundReason, "driver_company" | "vellon"> = {
  driver_fault: "driver_company",
  platform_mistake: "vellon",
  goodwill: "vellon",
};

export type RefundableRide = {
  id: string;
  companyName: string;
  currency: string;
  driverName: string | null;
  passengerName: string | null;
  passengerPhone: string | null;
  completedAt: string | null;
  fareFinal: number | null; // dollars
  chargedCents: number | null; // fare in cents — the refund ceiling
  refundedCents: number; // already refunded
  settlementRoute: string | null;
  refundable: boolean; // passes every guard below
  blockedReason: string | null; // why not, if refundable === false
  // Direct charges only: Vellon's application fee (fee + tax) on the ride, and
  // whether it has been handed back. feeCents is null on any other ride.
  feeCents: number | null;
  feeTaxCents: number;
  feeReturnedAt: string | null;
};

// A direct charge lives on the company's own Stripe account. A /refunds call
// from here goes to Vellon's platform, where that PaymentIntent does not exist;
// and the refund is the company's to give, out of its own balance. What Vellon
// can give back on such a ride is its own fee — returnVellonFee below.
const DIRECT_CHARGE_REFUND_BLOCK =
  "Charged on the company's own Stripe account — the company refunds it, not Vellon.";

// Find a passenger's completed card rides by phone, newest first, annotated with
// whether each can still be refunded. Phone match is a loose suffix contains —
// operators paste whatever format the passenger gave them.
export async function searchRefundableRides(
  slug: string,
  input: {
  phone: string;
  },
): Promise<{ ok: true; data: RefundableRide[] } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    if (!spokeStripeConfigured(spoke)) {
      return { ok: false, error: "Stripe is not configured (MGCJ_STRIPE_SECRET)." };
    }
    const digits = input.phone.replace(/[^0-9]/g, "");
    if (digits.length < 4) {
      return { ok: false, error: "Enter at least 4 digits of the passenger's phone." };
    }

    const mgcj = spokeSupabase(spoke);

    // Passengers whose phone contains the entered digits.
    const { data: passengers, error: pErr } = await mgcj
      .from("profiles")
      .select("id, name, phone")
      .ilike("phone", `%${digits}%`)
      .limit(25);
    if (pErr) throw new Error(pErr.message);
    if (!passengers || passengers.length === 0) return { ok: true, data: [] };

    const passengerById = new Map(passengers.map((p) => [p.id, p]));

    const { data: rides, error: rErr } = await mgcj
      .from("rides")
      .select(
        "id, company_id, driver_id, passenger_id, completed_at, fare_final, payment_method, payment_status, stripe_payment_intent_id, stripe_dispute_id, refunded_amount_cents, settlement_route, stripe_charge_account_id, application_fee_cents, application_fee_tax_cents, application_fee_returned_at, currency",
      )
      .in("passenger_id", [...passengerById.keys()])
      .eq("payment_method", "card")
      .eq("status", "completed")
      .order("completed_at", { ascending: false })
      .limit(50);
    if (rErr) throw new Error(rErr.message);
    if (!rides || rides.length === 0) return { ok: true, data: [] };

    // Resolve company + driver display names in bulk.
    const companyIds = [...new Set(rides.map((r) => r.company_id).filter(Boolean))];
    const driverIds = [...new Set(rides.map((r) => r.driver_id).filter(Boolean))];
    const companyNames = new Map<string, string>();
    const driverNames = new Map<string, string>();
    if (companyIds.length) {
      const { data } = await mgcj.from("companies").select("id, name").in("id", companyIds);
      for (const c of data ?? []) companyNames.set(c.id, c.name);
    }
    if (driverIds.length) {
      const { data } = await mgcj.from("profiles").select("id, name").in("id", driverIds);
      for (const d of data ?? []) driverNames.set(d.id, d.name);
    }

    const out: RefundableRide[] = rides.map((r) => {
      const passenger = passengerById.get(r.passenger_id);
      const chargedCents = r.fare_final != null ? Math.round(r.fare_final * 100) : null;
      const refundedCents = r.refunded_amount_cents ?? 0;

      let blockedReason: string | null = null;
      if (r.stripe_charge_account_id) blockedReason = DIRECT_CHARGE_REFUND_BLOCK;
      else if (r.stripe_dispute_id) blockedReason = "Charge is disputed — resolve the dispute, don't refund.";
      else if (!r.stripe_payment_intent_id) blockedReason = "No payment intent on this ride.";
      else if (r.payment_status !== "succeeded") {
        blockedReason =
          r.payment_status === "refunded"
            ? "Already fully refunded."
            : `Payment not captured (status: ${r.payment_status ?? "unknown"}).`;
      } else if (chargedCents == null) blockedReason = "No final fare recorded.";
      else if (refundedCents >= chargedCents) blockedReason = "Already fully refunded.";

      return {
        id: r.id,
        companyName: companyNames.get(r.company_id) ?? "Unknown company",
        currency: rowCurrency(r.currency),
        driverName: r.driver_id ? driverNames.get(r.driver_id) ?? null : null,
        passengerName: passenger?.name ?? null,
        passengerPhone: passenger?.phone ?? null,
        completedAt: r.completed_at,
        fareFinal: r.fare_final,
        chargedCents,
        refundedCents,
        settlementRoute: r.settlement_route ?? (r.stripe_charge_account_id ? "direct" : null),
        refundable: blockedReason === null,
        blockedReason,
        feeCents:
          r.stripe_charge_account_id && r.application_fee_cents > 0
            ? r.application_fee_cents
            : null,
        feeTaxCents: r.application_fee_tax_cents ?? 0,
        feeReturnedAt: r.application_fee_returned_at ?? null,
      };
    });

    return { ok: true, data: out };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function refundRide(
  slug: string,
  input: {
  rideId: string;
  amountCents?: number; // omit for a full refund of the remaining balance
  reason: RefundReason;
  },
): Promise<
  | { ok: true; refundId: string; amountCents: number; clawback: boolean }
  | { ok: false; error: string }
> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    if (!spokeStripeConfigured(spoke)) {
      return { ok: false, error: "Stripe is not configured (MGCJ_STRIPE_SECRET)." };
    }
    const absorbedBy = REFUND_ABSORBED_BY[input.reason];
    if (!absorbedBy) return { ok: false, error: "Unknown refund reason." };
    // The transfer clawback was retired with the transfers (mgcj-app design
    // note §16): nothing would take a driver-fault refund back from anyone.
    if (absorbedBy !== "vellon")
      return { ok: false, error: "Driver-fault refunds are no longer available — Vellon absorbs every refund it issues." };

    const mgcj = spokeSupabase(spoke);
    const { data: ride, error: rErr } = await mgcj
      .from("rides")
      .select(
        "id, company_id, payment_method, payment_status, stripe_payment_intent_id, stripe_dispute_id, fare_final, refunded_amount_cents, stripe_charge_account_id",
      )
      .eq("id", input.rideId)
      .maybeSingle();
    if (rErr) throw new Error(rErr.message);
    if (!ride) return { ok: false, error: "Ride not found." };

    // Guards — mirror searchRefundableRides so a stale UI can't push a bad refund.
    if (ride.payment_method !== "card") return { ok: false, error: "Not a card ride." };
    if (ride.stripe_charge_account_id) return { ok: false, error: DIRECT_CHARGE_REFUND_BLOCK };
    if (ride.stripe_dispute_id)
      return { ok: false, error: "Charge is disputed — resolve the dispute instead of refunding." };
    if (!ride.stripe_payment_intent_id)
      return { ok: false, error: "No payment intent on this ride." };
    if (ride.payment_status !== "succeeded")
      return { ok: false, error: `Payment not captured (status: ${ride.payment_status ?? "unknown"}).` };
    if (ride.fare_final == null) return { ok: false, error: "No final fare recorded." };

    const chargedCents = Math.round(ride.fare_final * 100);
    const priorRefunded = ride.refunded_amount_cents ?? 0;
    const remaining = chargedCents - priorRefunded;
    if (remaining <= 0) return { ok: false, error: "Already fully refunded." };

    const amount = input.amountCents ?? remaining;
    if (!Number.isInteger(amount) || amount <= 0)
      return { ok: false, error: "Refund amount must be a positive whole number of cents." };
    if (amount > remaining)
      return { ok: false, error: `Refund exceeds the remaining balance ($${round2(remaining / 100)}).` };

    // Issue the refund. metadata carries the who-absorbs-it decision to the
    // webhook so it applies the clawback without racing our own DB write. The
    // idempotency key folds in the prior-refunded total so a genuine second
    // partial isn't collapsed into the first, but a double-submit of the SAME
    // partial is.
    const refund = await spokeStripePost(
      spoke,
      "/refunds",
      {
        payment_intent: ride.stripe_payment_intent_id,
        amount: amount.toString(),
        "metadata[ride_id]": ride.id,
        "metadata[reason]": input.reason,
        "metadata[absorbed_by]": absorbedBy,
      },
      `refund-${ride.id}-${priorRefunded}-${amount}`,
    );
    if (refund.error) {
      return { ok: false, error: refund.error.message ?? "Stripe refused the refund." };
    }

    const newRefunded = priorRefunded + (refund.amount ?? amount);
    const fullyRefunded = newRefunded >= chargedCents;

    // Record for immediate display. The webhook will also write these (and, for
    // driver_fault, perform the transfer clawback) — every field here is
    // idempotent with it, so whichever lands second is harmless.
    const patch: Record<string, unknown> = {
      refunded_amount_cents: newRefunded,
      refunded_at: new Date().toISOString(),
      stripe_refund_id: refund.id,
      refund_reason: input.reason,
      refund_absorbed_by: absorbedBy,
    };
    if (fullyRefunded) patch.payment_status = "refunded";
    await mgcj.from("rides").update(patch).eq("id", ride.id);

    await writeAudit({
      actorUserId: owner.id,
      projectSlug: spoke.slug,
      action: "ride.refund",
      target: ride.id,
      after: {
        amountCents: amount,
        reason: input.reason,
        absorbedBy,
        refundId: refund.id,
        fullyRefunded,
      },
    });

    return {
      ok: true,
      refundId: refund.id,
      amountCents: amount,
      clawback: false,
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Return Vellon's fee ─────────────────────────────────────────────
// On a direct charge the fare is the company's and so is refunding it. The one
// thing Vellon holds from the ride is its application fee, and this hands it
// back: an application-fee refund, Vellon's balance -> the company's. The
// passenger is not involved.
//
// WHOLE FEE ONLY, tax included — there is no amount to type and no fee/tax
// split to round. The fee object lives on the PLATFORM; finding it means
// reading the charge on the company's account first.
//
// Safe to press twice: the fee is read back before anything is sent, so a
// return that reached Stripe but not the ride row is recorded, not repeated.
type StripeAppFee = {
  id?: string;
  amount?: number;
  amount_refunded?: number;
  refunds?: { data?: { id: string }[] };
  error?: { message?: string };
};

export async function returnVellonFee(
  slug: string,
  input: { rideId: string },
): Promise<
  | { ok: true; returnedCents: number; taxCents: number }
  | { ok: false; error: string }
> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    if (!spokeStripeConfigured(spoke)) {
      return { ok: false, error: "Stripe is not configured (MGCJ_STRIPE_SECRET)." };
    }
    const mgcj = spokeSupabase(spoke);
    const { data: ride, error: rErr } = await mgcj
      .from("rides")
      .select(
        "id, company_id, payment_method, stripe_payment_intent_id, stripe_charge_account_id, application_fee_cents, application_fee_tax_cents, application_fee_returned_at",
      )
      .eq("id", input.rideId)
      .maybeSingle();
    if (rErr) throw new Error(rErr.message);
    if (!ride) return { ok: false, error: "Ride not found." };
    if (ride.payment_method !== "card" || !ride.stripe_charge_account_id)
      return { ok: false, error: "Not a card fare charged on a company's Stripe account." };
    if (!ride.stripe_payment_intent_id)
      return { ok: false, error: "No payment intent on this ride." };
    if (!(ride.application_fee_cents > 0))
      return { ok: false, error: "Vellon took no fee on this ride." };
    if (ride.application_fee_returned_at)
      return { ok: false, error: "The fee on this ride was already returned." };

    const pi = await spokeStripeGet(
      spoke,
      `/payment_intents/${ride.stripe_payment_intent_id}?expand[]=latest_charge`,
      ride.stripe_charge_account_id,
    );
    if (pi.error) return { ok: false, error: pi.error.message ?? "Stripe could not read the charge." };
    const feeRef = pi.latest_charge?.application_fee;
    const feeId: string | null = typeof feeRef === "string" ? feeRef : feeRef?.id ?? null;
    if (!feeId) return { ok: false, error: "Stripe shows no application fee on this charge." };

    let fee: StripeAppFee = await spokeStripeGet(spoke, `/application_fees/${feeId}`);
    if (fee.error) return { ok: false, error: fee.error.message ?? "Stripe could not read the fee." };
    const amount = fee.amount ?? 0;
    const already = fee.amount_refunded ?? 0;
    // The ride row sizes the tax figures and the document; a fee at Stripe that
    // is not the one recorded would make both wrong.
    if (amount !== ride.application_fee_cents) {
      return {
        ok: false,
        error: `Stripe's fee on this charge is ${amount} cents but the ride records ${ride.application_fee_cents}. Not returned — look at the ride first.`,
      };
    }

    let refundId: string | null = fee.refunds?.data?.[0]?.id ?? null;
    if (already < amount) {
      const refund = await spokeStripePost(
        spoke,
        `/application_fees/${feeId}/refunds`,
        { amount: String(amount - already), "metadata[ride_id]": ride.id },
        `fee-return-${ride.id}-${already}`,
      );
      if (refund.error) {
        return { ok: false, error: refund.error.message ?? "Stripe refused to return the fee." };
      }
      refundId = refund.id ?? refundId;
      fee = await spokeStripeGet(spoke, `/application_fees/${feeId}`);
      if ((fee.amount_refunded ?? 0) < amount) {
        return { ok: false, error: "Stripe accepted the return but the fee does not read as fully returned yet. Try again in a moment." };
      }
    }

    const taxCents = ride.application_fee_tax_cents ?? 0;
    const { error: uErr } = await mgcj
      .from("rides")
      .update({
        application_fee_returned_cents: amount,
        application_fee_tax_returned_cents: taxCents > 0 ? taxCents : null,
        application_fee_returned_at: new Date().toISOString(),
        application_fee_refund_id: refundId,
      })
      .eq("id", ride.id);
    if (uErr) {
      return {
        ok: false,
        error: `The fee was returned at Stripe but the ride was not updated (${uErr.message}). Press Return fee again to record it — nothing will be sent twice.`,
      };
    }

    await writeAudit({
      actorUserId: owner.id,
      projectSlug: spoke.slug,
      action: "ride.fee_return",
      target: ride.id,
      after: { returnedCents: amount, taxCents, feeId, refundId },
    });

    return { ok: true, returnedCents: amount, taxCents };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Refunds by reason (live from mgcj) ──────────────────────────────
// Turns the single blended "refunds netted out of fees" figure on the Revenue
// KPI into an accountable breakdown by WHY. Parallels Dispute costs: money
// Vellon spent on refunds, billed to no company.
//
// Money figures per row (all mechanical, never re-derived from a live rate):
//   grossRefunded = refunded_amount_cents          (what left Vellon's balance)
//   clawedBack    = transfer_reversed_cents         (what came back off the driver/
//                                                     company transfer)
//   absorbed      = max(0, gross·(1 − pct/100) − clawed)   (Vellon's REAL loss)
//
// Why absorbed is NOT gross − clawed: the fare is transfer + Vellon-fee + Stripe
// (see 20260730_ops_revenue_net_refunds.sql). The passenger paid the fee INSIDE
// the fare and gets it back in the refund — money in, money out, a wash for
// Vellon. gross − clawed is ops_revenue's *netting term* (only a loss once
// subtracted from the booked fee); standalone it double-counts that fee. So we
// strip the fee's share of the refund (gross·pct/100) and subtract the clawback.
// Verified across cases (pct = the frozen platform_fee_percent_at_completion):
//   • full vellon (clawed 0)       -> gross·(1−pct/100) = transfer + Stripe
//   • full driver_fault (clawed=transfer) -> ≈ Stripe fee only (~$0)
//   • partial driver_fault (clawed=refund) -> 0 (fee covers it)
//   • FAILED driver_fault clawback (clawed 0) -> full transfer+Stripe, correctly
//                                                 until it's manually recovered
// max(0, …) guards the case where the fee alone exceeds the un-clawed remainder.
// If pct is null (old/seeded rides), it falls back to gross − clawed — the safe
// over-estimate. Refunds issued out-of-band (straight in Stripe) carry no reason
// metadata and fall in 'uncategorized' rather than being dropped.
//
// Bucketed by refunded_at — when Vellon actually paid it — like Dispute costs
// bucket by opened_at (a cost-incurred lens, deliberately NOT the ride's
// completion month that ops_revenue nets against). Direct select rather than an
// RPC: refunds are rare events, comfortably under the 1000-row page cap, same as
// getStrandedSettlements.

export type RefundReasonKey =
  | "driver_fault"
  | "platform_mistake"
  | "goodwill"
  | "uncategorized";

function reasonKeyOf(reason: string | null): RefundReasonKey {
  if (reason === "driver_fault" || reason === "platform_mistake" || reason === "goodwill") {
    return reason;
  }
  return "uncategorized";
}

type RefundBucket = {
  count: number;
  grossRefunded: number;
  clawedBack: number;
  absorbed: number;
};

export type RefundsByReason = {
  from: string;
  to: string;
  totals: RefundBucket;
  byReason: ({ reason: RefundReasonKey } & RefundBucket)[];
  byCompany: {
    companyId: string;
    companyName: string;
    count: number;
    absorbed: number;
  }[];
  recent: {
    id: string;
    companyName: string | null;
    reason: RefundReasonKey;
    grossRefunded: number;
    absorbed: number;
    refundedAt: string;
  }[];
};

export async function getRefundsByReason(
  slug: string,
  input: {
  fromISO: string;
  toISO: string;
  },
): Promise<{ ok: true; data: RefundsByReason } | { ok: false; error: string }> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  try {
    const mgcj = spokeSupabase(spoke);
    const { data, error } = await mgcj
      .from("rides")
      .select(
        "id, company_id, refund_reason, refund_absorbed_by, refunded_amount_cents, transfer_reversed_cents, platform_fee_percent_at_completion, refunded_at",
      )
      .not("refunded_at", "is", null)
      .gt("refunded_amount_cents", 0)
      // Platform charges only. A refund on a direct charge is issued by the
      // company out of its own Stripe balance and Vellon keeps its fee, so it
      // is not a Vellon cost in any bucket here.
      .is("stripe_charge_account_id", null)
      .gte("refunded_at", input.fromISO)
      .lt("refunded_at", input.toISO)
      .order("refunded_at", { ascending: false });
    if (error) throw new Error(error.message);

    // Vellon's real loss on a refund: strip the fee's share (a wash — see the
    // header comment) and the clawback, floored at zero.
    const absorbedOf = (
      refundedCents: number | null,
      reversedCents: number | null,
      feePct: number | null,
    ): number => {
      const gross = (refundedCents ?? 0) / 100;
      const clawed = (reversedCents ?? 0) / 100;
      const pct = Number(feePct) || 0; // null/NaN -> 0 -> safe over-estimate
      return Math.max(0, gross * (1 - pct / 100) - clawed);
    };

    const rows = data ?? [];

    const companyIds = [...new Set(rows.map((r) => r.company_id).filter(Boolean))];
    const names = new Map<string, string>();
    if (companyIds.length > 0) {
      const { data: companies } = await mgcj
        .from("companies")
        .select("id, name")
        .in("id", companyIds);
      for (const c of companies ?? []) names.set(c.id, c.name);
    }

    const emptyBucket = (): RefundBucket => ({
      count: 0,
      grossRefunded: 0,
      clawedBack: 0,
      absorbed: 0,
    });
    const totals = emptyBucket();
    const byReason = new Map<RefundReasonKey, RefundBucket>();
    const byCompany = new Map<string, RefundsByReason["byCompany"][number]>();

    for (const r of rows) {
      const gross = (r.refunded_amount_cents ?? 0) / 100;
      const clawed = (r.transfer_reversed_cents ?? 0) / 100;
      const absorbed = absorbedOf(
        r.refunded_amount_cents,
        r.transfer_reversed_cents,
        r.platform_fee_percent_at_completion,
      );
      const key = reasonKeyOf(r.refund_reason);

      const add = (b: RefundBucket) => {
        b.count += 1;
        b.grossRefunded += gross;
        b.clawedBack += clawed;
        b.absorbed += absorbed;
      };
      add(totals);
      const rb = byReason.get(key) ?? emptyBucket();
      add(rb);
      byReason.set(key, rb);

      const ck = r.company_id ?? "unattributed";
      const c =
        byCompany.get(ck) ??
        {
          companyId: ck,
          companyName: names.get(ck) ?? "Unattributed",
          count: 0,
          absorbed: 0,
        };
      c.count += 1;
      c.absorbed = round2(c.absorbed + absorbed);
      byCompany.set(ck, c);
    }

    const finishBucket = (b: RefundBucket): RefundBucket => ({
      count: b.count,
      grossRefunded: round2(b.grossRefunded),
      clawedBack: round2(b.clawedBack),
      absorbed: round2(b.absorbed),
    });

    // Stable, meaningful order for the reason table.
    const REASON_ORDER: RefundReasonKey[] = [
      "platform_mistake",
      "goodwill",
      "driver_fault",
      "uncategorized",
    ];

    return {
      ok: true,
      data: {
        from: input.fromISO,
        to: input.toISO,
        totals: finishBucket(totals),
        byReason: REASON_ORDER.filter((k) => byReason.has(k)).map((k) => ({
          reason: k,
          ...finishBucket(byReason.get(k)!),
        })),
        byCompany: [...byCompany.values()]
          .map((c) => ({ ...c, absorbed: round2(c.absorbed) }))
          .sort((a, b) => b.absorbed - a.absorbed),
        recent: rows.slice(0, 25).map((r) => ({
          id: r.id,
          companyName: r.company_id ? names.get(r.company_id) ?? null : null,
          reason: reasonKeyOf(r.refund_reason),
          grossRefunded: round2((r.refunded_amount_cents ?? 0) / 100),
          absorbed: round2(
            absorbedOf(
              r.refunded_amount_cents,
              r.transfer_reversed_cents,
              r.platform_fee_percent_at_completion,
            ),
          ),
          refundedAt: r.refunded_at,
        })),
      },
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ── Combined dashboard load ─────────────────────────────────────────
// The Revenue dashboard's five on-mount reads collapse into this single
// server action. Two wins over calling them separately from the client:
//   1. Next.js serializes concurrent server actions, so five separate calls
//      ran back-to-back; here the five reads run in parallel via Promise.all.
//   2. requirePlatformOwner() is called once for the whole request — the
//      per-action guards inside each read hit the request-scoped cache()
//      instead of re-verifying, so there's one auth check, not five.
// Invoices (their own month selector) and the refund search (interactive)
// stay separate on purpose.
export async function getRevenueOverview(
  slug: string,
  input: {
  fromISO: string;
  toISO: string;
  },
): Promise<{
  revenue: Awaited<ReturnType<typeof getRevenue>>;
  settlement: Awaited<ReturnType<typeof getSettlementReconciliation>>;
  disputeCosts: Awaited<ReturnType<typeof getDisputeCosts>>;
  stranded: Awaited<ReturnType<typeof getStrandedSettlements>>;
  refunds: Awaited<ReturnType<typeof getRefundsByReason>>;
}> {
  await requirePlatformOwner();
  const [revenue, settlement, disputeCosts, stranded, refunds] =
    await Promise.all([
      getRevenue(slug, input),
      getSettlementReconciliation(slug, input),
      getDisputeCosts(slug, input),
      getStrandedSettlements(slug),
      getRefundsByReason(slug, input),
    ]);
  return { revenue, settlement, disputeCosts, stranded, refunds };
}
