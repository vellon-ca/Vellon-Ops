"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import {
  getRevenueOverview,
  generateInvoices,
  listInvoices,
  updateInvoiceStatus,
  sendInvoice,
  previewInvoicePdf,
  previewInvoices,
  syncDisputeCosts,
  getDisputeCosts,
  getStrandedSettlements,
  getSettlementReconciliation,
  getRefundsByReason,
  searchRefundableRides,
  refundRide,
  returnVellonFee,
  type Revenue,
  type RevenueSummary,
  type ServiceFees,
  type Invoice,
  type DisputeCosts,
  type StrandedSettlements,
  type SettlementReconciliation,
  type SettlementByCurrency,
  type SettlementState,
  type RefundsByReason,
  type RefundReasonKey,
  type RefundableRide,
  type RefundReason,
} from "@/app/(app)/[slug]/revenue/actions";
import { formatMoney, sortCurrencies } from "@/lib/money";

// Dark-mode categorical slots 1 (blue) & 2 (aqua) — validated CVD-safe pair.
const CARD = "#3987e5";
const CASH = "#199e70";

// Only for what is always Canadian (Vellon's old platform charges, disputes) or
// already converted. Anything else goes through formatMoney with its currency.
const cad = (n: number) => formatMoney(n, "CAD");

const card = "rounded-xl border border-zinc-800 bg-zinc-900/40 p-4";

// UTC month helpers (match the RPC's UTC bucketing).
function monthKey(d: Date) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function monthLabel(first: string) {
  // first = 'YYYY-MM-DD'
  const [y, m] = first.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-CA", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

type Preset = { label: string; months: number };
const PRESETS: Preset[] = [
  { label: "This month", months: 1 },
  { label: "3 months", months: 3 },
  { label: "6 months", months: 6 },
  { label: "12 months", months: 12 },
];

function rangeFor(months: number): { fromISO: string; toISO: string } {
  const now = new Date();
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const from = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1),
  );
  return { fromISO: from.toISOString(), toISO: to.toISOString() };
}

// Result slices from the combined overview load, threaded down to each section
// so the dashboard renders from one round-trip instead of each section
// self-fetching on mount.
type SettlementResult = Awaited<ReturnType<typeof getSettlementReconciliation>>;
type DisputeCostsResult = Awaited<ReturnType<typeof getDisputeCosts>>;
type StrandedResult = Awaited<ReturnType<typeof getStrandedSettlements>>;
type RefundsResult = Awaited<ReturnType<typeof getRefundsByReason>>;

export function RevenueDashboard({ slug }: { slug: string }) {
  const [preset, setPreset] = useState(2); // "6 months"
  const [revenue, setRevenue] = useState<Revenue | null>(null);
  // "ALL" = everything together in CAD. Only offered with 2+ currencies.
  const [view, setView] = useState("ALL");
  const [settlement, setSettlement] = useState<SettlementResult | null>(null);
  const [disputeCosts, setDisputeCosts] = useState<DisputeCostsResult | null>(null);
  const [stranded, setStranded] = useState<StrandedResult | null>(null);
  const [refunds, setRefunds] = useState<RefundsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = useCallback(() => {
    const { fromISO, toISO } = rangeFor(PRESETS[preset].months);
    startTransition(async () => {
      const res = await getRevenueOverview(slug, { fromISO, toISO });
      if (res.revenue.ok) {
        setRevenue(res.revenue.data);
        setError(null);
      } else setError(res.revenue.error);
      setSettlement(res.settlement);
      setDisputeCosts(res.disputeCosts);
      setStranded(res.stranded);
      setRefunds(res.refunds);
    });
  }, [preset]);

  useEffect(() => {
    load();
  }, [load]);

  // A range can lack the chosen currency, or the rates behind "All": fall back
  // to CAD rather than an empty page.
  const several = (revenue?.currencies.length ?? 0) > 1;
  const shown =
    !revenue ? null
    : view === "ALL" ? (revenue.combined ? "ALL" : "CAD")
    : revenue.byCurrency[view] ? view
    : revenue.combined ? "ALL" : "CAD";
  const rev: RevenueSummary | null =
    !revenue || !shown ? null : shown === "ALL" ? revenue.combined : revenue.byCurrency[shown];
  const converted = several && shown === "ALL";
  const money = (n: number) => formatMoney(n, rev?.currency ?? "CAD");

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-zinc-100">Revenue</h1>
          <p className="mt-1 text-sm text-zinc-500">
            Platform fees by company, card vs cash, over time. Cash fees are
            billed monthly — generate invoices below.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-md border border-zinc-800 p-0.5">
            {PRESETS.map((p, i) => (
              <button
                key={p.label}
                onClick={() => setPreset(i)}
                className={
                  "rounded px-2.5 py-1 text-xs " +
                  (i === preset
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-300")
                }
              >
                {p.label}
              </button>
            ))}
          </div>
          <button
            onClick={load}
            className="rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800/50"
          >
            {pending ? "…" : "Refresh"}
          </button>
        </div>
      </div>

      {error && (
        <p className="mt-4 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {revenue && rev && (
        <div className="mt-6 space-y-8">
          {several && (
            <CurrencyBar revenue={revenue} shown={shown!} onPick={setView} />
          )}

          {/* KPI row */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile
              label={converted ? "Platform fees, all in CAD" : "Platform fees"}
              value={(converted ? "≈ " : "") + money(rev.totals.fee)}
              accent
              sub={
                [
                  rev.totals.cancelFee !== 0
                    ? `incl. ${money(rev.totals.cancelFee)} cancellation fees`
                    : null,
                  rev.totals.refunds > 0 ? `net of ${money(rev.totals.refunds)} refunded` : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
            />
            <Tile
              label="Card fees"
              value={money(rev.totals.cardFee)}
              dot={CARD}
              sub={
                rev.totals.feeReturned > 0
                  ? `auto-collected, net of ${money(rev.totals.feeReturned)} returned to companies`
                  : rev.totals.refunds > 0
                    ? "auto-collected, net of refunds"
                    : "auto-collected"
              }
            />
            {/* Account rides (business accounts) are billed monthly like cash,
                so they share the tile; it is renamed only once there are some. */}
            <Tile
              label={rev.totals.accountFee !== 0 ? "Billed fees" : "Cash fees"}
              value={money(rev.totals.cashFee)}
              dot={CASH}
              sub={
                rev.totals.accountFee !== 0
                  ? `cash ${money(rev.totals.cashFee - rev.totals.accountFee)} · account rides ${money(rev.totals.accountFee)} · billed monthly`
                  : "billed monthly"
              }
            />
            <Tile label="Completed rides" value={rev.totals.rides.toLocaleString()} />
          </div>

          {/* Tax on the fee is a liability, so it sits apart from the fee tiles
              and is in none of them. Hidden while the fee is untaxed. Shown when
              negative too: returns can outweigh a range's tax, and that is a
              credit owed back, not nothing. */}
          {rev.totals.feeTax !== 0 && (
            <div className={card}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                <p className="text-sm text-zinc-400">GST/HST charged on fees</p>
                <p className="text-lg font-semibold text-zinc-100">{money(rev.totals.feeTax)}</p>
              </div>
              <p className="mt-1 text-xs text-zinc-500">
                {money(rev.totals.cardFeeTax)} collected with card fees, {money(rev.totals.cashFeeTax)} billed
                on cash invoices, net of tax on fees returned. Owed to the CRA and not included in the
                fee figures above.
              </p>
            </div>
          )}

          <FeeTrend data={rev.byMonth} currency={rev.currency} />

          {/* By company */}
          <section>
            <h2 className="text-sm font-semibold text-zinc-300">By company</h2>
            <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
              <table className="w-full min-w-[600px] text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                    <th className="px-4 py-2.5 font-medium">Company</th>
                    <th className="px-4 py-2.5 text-right font-medium">Card fee</th>
                    <th className="px-4 py-2.5 text-right font-medium">Cash fee</th>
                    <th className="px-4 py-2.5 text-right font-medium">Total fee</th>
                    <th className="px-4 py-2.5 text-right font-medium">Rides</th>
                  </tr>
                </thead>
                <tbody>
                  {rev.byCompany.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-zinc-500">
                        No completed rides in this range.
                      </td>
                    </tr>
                  )}
                  {rev.byCompany.map((c) => (
                    <tr key={c.companyId} className="border-b border-zinc-900 last:border-0">
                      <td className="px-4 py-2.5 text-zinc-200">{c.companyName}</td>
                      <td className="px-4 py-2.5 text-right text-zinc-400">{money(c.cardFee)}</td>
                      <td className="px-4 py-2.5 text-right text-zinc-400">{money(c.cashFee)}</td>
                      <td className="px-4 py-2.5 text-right font-medium text-zinc-100">
                        {money(c.totalFee)}
                        {c.currency !== rev.currency && (
                          <span className="block text-xs font-normal text-zinc-500">
                            {formatMoney(
                              revenue.byCurrency[c.currency]?.byCompany.find(
                                (n) => n.companyId === c.companyId,
                              )?.totalFee ?? 0,
                              c.currency,
                            )}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right text-zinc-500">{c.rides}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <ServiceSplitSection rev={rev} />

          <SettlementSection
          slug={slug}
            fromISO={rangeFor(PRESETS[preset].months).fromISO}
            toISO={rangeFor(PRESETS[preset].months).toISO}
            preloaded={settlement}
            currency={shown!}
          />

          <DisputeSection
          slug={slug}
            fromISO={rangeFor(PRESETS[preset].months).fromISO}
            toISO={rangeFor(PRESETS[preset].months).toISO}
            preloadedCosts={disputeCosts}
            preloadedStranded={stranded}
          />

          <RefundsByReasonSection
          slug={slug}
            fromISO={rangeFor(PRESETS[preset].months).fromISO}
            toISO={rangeFor(PRESETS[preset].months).toISO}
            preloaded={refunds}
          />

          <RefundSection slug={slug} />

          <InvoiceSection slug={slug} />
        </div>
      )}
    </div>
  );
}

// ── Currency switch ─────────────────────────────────────────────────
// Shown only once a company outside Canada has activity. "All" adds everything
// up in CAD at Bank of Canada rates, so it is approximate; each currency button
// shows the exact figures, unconverted.
function CurrencyBar({
  revenue,
  shown,
  onPick,
}: {
  revenue: Revenue;
  shown: string;
  onPick: (view: string) => void;
}) {
  const options = [...(revenue.combined ? ["ALL"] : []), ...revenue.currencies];
  return (
    <div>
      <div className="inline-flex rounded-md border border-zinc-800 p-0.5">
        {options.map((o) => (
          <button
            key={o}
            onClick={() => onPick(o)}
            aria-pressed={o === shown}
            className={
              "rounded px-2.5 py-1 text-xs " +
              (o === shown ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300")
            }
          >
            {o === "ALL" ? "All in CAD" : o}
          </button>
        ))}
      </div>
      {shown === "ALL" && (
        <p className="mt-2 text-xs text-zinc-500">
          {revenue.currencies
            .map((c) => formatMoney(revenue.byCurrency[c].totals.fee, c))
            .join(" + ")}
          , converted at Bank of Canada rates: each past month at its average, this month at
          the latest rate ({revenue.rates.map((r) => `1 ${r.currency} = ${r.rate.toFixed(4)} CAD`).join(", ")}).
          Approximate: Stripe also keeps about 2% when it converts a card fee, and a cash fee
          is only converted once the company pays it.
        </p>
      )}
      {revenue.ratesError && (
        <p className="mt-2 text-xs text-amber-400">
          The combined total is unavailable: {revenue.ratesError} Each currency below is exact.
        </p>
      )}
    </div>
  );
}

// ── Settlement reconciliation ───────────────────────────────────────
// Company-wide answer to "where did each company's card money actually go this
// period?" — the rollup by settlement state that per-ride views can't give.
// Sums the frozen transfer_amount_cents snapshot; see getSettlementReconciliation.

// Human labels for the raw settlement_route values, for the detail table.
const ROUTE_LABEL: Record<string, string> = {
  driver_transfer: "Paid to driver",
  company_transfer: "Paid to company",
  direct: "Charged on company's account",
  platform_invoiced: "Held on platform",
  transfer_failed: "Transfer failed",
  transfer_reversed: "Reversed (dispute)",
  refund_reversed: "Clawed back (refund)",
  reversal_failed: "Clawback failed",
  retransfer_failed: "Re-payment failed",
  refund_review: "Refunded out-of-band",
  unsettled: "Unsettled",
};
const routeLabel = (r: string) => ROUTE_LABEL[r] ?? r.replace(/_/g, " ");

const STATE_META: Record<
  SettlementState,
  { label: string; dot: string; sub: string }
> = {
  paid_drivers: {
    label: "Paid to drivers",
    dot: "#199e70",
    sub: "driver_direct, straight to their account",
  },
  paid_companies: {
    label: "Paid to companies",
    dot: "#3987e5",
    sub: "transferred, or charged on their own account",
  },
  held: {
    label: "Held / pending sweep",
    dot: "#c99a3a",
    sub: "no Connect account yet — swept hourly",
  },
  reversed: {
    label: "Reversed",
    dot: "#8a8f98",
    sub: "clawed back by a dispute or refund",
  },
  attention: {
    label: "Needs attention",
    dot: "#e5484d",
    sub: "failed transfers / manual review",
  },
  unsettled: {
    label: "Unsettled",
    dot: "#6a6f78",
    sub: "completed card ride, no transfer recorded",
  },
  other: {
    label: "Other",
    dot: "#6a6f78",
    sub: "unrecognized settlement route",
  },
};

// Order the state tiles by operational salience, not amount.
const STATE_ORDER: SettlementState[] = [
  "paid_drivers",
  "paid_companies",
  "held",
  "attention",
  "reversed",
  "unsettled",
  "other",
];

function SettlementSection({
  slug,
  fromISO,
  toISO,
  preloaded,
  currency,
}: {
  slug: string;
  fromISO: string;
  toISO: string;
  preloaded: SettlementResult | null;
  /** A currency, or "ALL": one block per currency, since it is never converted. */
  currency: string;
}) {
  const [data, setData] = useState<SettlementByCurrency | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = useCallback(() => {
    startTransition(async () => {
      const res = await getSettlementReconciliation(slug, { fromISO, toISO });
      if (res.ok) {
        setData(res.data);
        setError(null);
      } else setError(res.error);
    });
  }, [fromISO, toISO]);

  // Seed from the parent's combined load; self-fetch only if it wasn't provided.
  useEffect(() => {
    if (preloaded) {
      if (preloaded.ok) {
        setData(preloaded.data);
        setError(null);
      } else setError(preloaded.error);
    } else {
      load();
    }
  }, [preloaded, load]);

  const blocks = !data
    ? []
    : currency !== "ALL"
      ? [currency]
      : Object.keys(data).filter((c) => data[c].totalRides > 0);
  if (data && blocks.length === 0) blocks.push("CAD");

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-300">
            Settlement reconciliation
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Where each company&apos;s <em>card</em> money landed this period —
            the driver/company share, by settlement state.
          </p>
        </div>
        {pending && <span className="text-xs text-zinc-600">…</span>}
      </div>

      {error && (
        <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {!error &&
        data &&
        blocks.map((c) => (
          <div key={c}>
            {blocks.length > 1 && (
              <p className="mt-4 text-xs font-medium text-zinc-400">{c}</p>
            )}
            <SettlementBlock data={data[c]} currency={c} />
          </div>
        ))}
    </section>
  );
}

function SettlementBlock({
  data,
  currency,
}: {
  /** Undefined when the range has no card rides in this currency. */
  data: SettlementReconciliation | undefined;
  currency: string;
}) {
  const money = (n: number) => formatMoney(n, currency);

  // Only render a state tile if it has activity — keeps the row focused on what
  // actually happened this period rather than a grid of zeros.
  const activeStates = data ? STATE_ORDER.filter((s) => data.byState[s].rides > 0) : [];

  // Footer sums the per-company columns (not byState) so it reconciles to the
  // exact same cent as the rows above it — total == the five columns' sum.
  const footer = useMemo(() => {
    const f = { paidDrivers: 0, paidCompanies: 0, held: 0, attention: 0, other: 0, total: 0 };
    for (const c of data?.byCompany ?? []) {
      f.paidDrivers += c.paidDrivers;
      f.paidCompanies += c.paidCompanies;
      f.held += c.held;
      f.attention += c.attention;
      f.other += c.other;
      f.total += c.total;
    }
    return f;
  }, [data]);

  return (
    <>
      {(!data || data.totalRides === 0) && (
        <p className="mt-3 rounded-xl border border-zinc-800 px-4 py-6 text-center text-sm text-zinc-500">
          No completed card rides in this range.
        </p>
      )}

      {data && data.totalRides > 0 && (
        <>
          {data.attentionRides > 0 && (
            <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/30 px-3 py-2 text-sm text-red-300">
              {data.attentionRides} ride{data.attentionRides === 1 ? "" : "s"} in a
              failed or manual-review state ({money(data.byState.attention.amount)}).
              See the routes below — these are also on the Needs Attention list.
            </p>
          )}

          {/* State tiles */}
          <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {activeStates.map((s) => (
              <Tile
                key={s}
                label={STATE_META[s].label}
                value={money(data.byState[s].amount)}
                dot={STATE_META[s].dot}
                sub={`${data.byState[s].rides} ride${
                  data.byState[s].rides === 1 ? "" : "s"
                } · ${STATE_META[s].sub}`}
              />
            ))}
          </div>

          {/* By company. Columns are exhaustive and reconcile: drivers +
              company + held + attention + other == total, per row and footer. */}
          <div className="mt-4 overflow-x-auto rounded-xl border border-zinc-800">
            <table className="w-full min-w-[820px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                  <th className="px-4 py-2.5 font-medium">Company</th>
                  <th className="px-4 py-2.5 text-right font-medium">To drivers</th>
                  <th className="px-4 py-2.5 text-right font-medium">To company</th>
                  <th className="px-4 py-2.5 text-right font-medium">Held</th>
                  <th className="px-4 py-2.5 text-right font-medium">Attention</th>
                  <th className="px-4 py-2.5 text-right font-medium">Other</th>
                  <th className="px-4 py-2.5 text-right font-medium">Total</th>
                  <th className="px-4 py-2.5 text-right font-medium">Rides</th>
                </tr>
              </thead>
              <tbody>
                {data.byCompany.map((c) => (
                  <tr key={c.companyId} className="border-b border-zinc-900 last:border-0">
                    <td className="px-4 py-2.5 text-zinc-200">{c.companyName}</td>
                    <td className="px-4 py-2.5 text-right text-zinc-400">
                      {c.paidDrivers > 0 ? money(c.paidDrivers) : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right text-zinc-400">
                      {c.paidCompanies > 0 ? money(c.paidCompanies) : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right text-amber-300/80">
                      {c.held > 0 ? money(c.held) : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right text-red-300/80">
                      {c.attention > 0 ? money(c.attention) : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right text-zinc-500">
                      {c.other !== 0 ? money(c.other) : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right font-medium text-zinc-100">
                      {money(c.total)}
                    </td>
                    <td className="px-4 py-2.5 text-right text-zinc-500">{c.rides}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-zinc-800 text-sm">
                  <td className="px-4 py-2.5 text-zinc-500">All companies</td>
                  <td className="px-4 py-2.5 text-right text-zinc-400">
                    {money(footer.paidDrivers)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-zinc-400">
                    {money(footer.paidCompanies)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-amber-300/80">
                    {money(footer.held)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-red-300/80">
                    {money(footer.attention)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-zinc-500">
                    {money(footer.other)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold text-zinc-100">
                    {money(footer.total)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-zinc-500">
                    {data.totalRides}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* Raw route detail — the exact settlement_route breakdown */}
          <details className="mt-3 rounded-xl border border-zinc-800">
            <summary className="cursor-pointer px-4 py-2.5 text-xs font-medium uppercase tracking-wide text-zinc-500 hover:text-zinc-300">
              Route detail
            </summary>
            <div className="overflow-x-auto border-t border-zinc-800">
              <table className="w-full min-w-[480px] text-left text-sm">
                <tbody>
                  {data.byRoute.map((r) => (
                    <tr key={r.route} className="border-b border-zinc-900 last:border-0">
                      <td className="px-4 py-2.5">
                        <span className="flex items-center gap-2 text-zinc-300">
                          <span
                            className="inline-block h-2 w-2 rounded-full"
                            style={{ background: STATE_META[r.state].dot }}
                          />
                          {routeLabel(r.route)}
                          <code className="text-[10px] text-zinc-600">{r.route}</code>
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right text-zinc-500">{r.rides}</td>
                      <td className="px-4 py-2.5 text-right font-medium text-zinc-200">
                        {money(r.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </>
  );
}

// ── Dispute costs ───────────────────────────────────────────────────
// Vellon's own cost of chargebacks — money that touches no ride's settlement
// math and is therefore invisible everywhere else on the platform.
function DisputeSection({
  slug,
  fromISO,
  toISO,
  preloadedCosts,
  preloadedStranded,
}: {
  slug: string;
  fromISO: string;
  toISO: string;
  preloadedCosts: DisputeCostsResult | null;
  preloadedStranded: StrandedResult | null;
}) {
  const [costs, setCosts] = useState<DisputeCosts | null>(null);
  const [stranded, setStranded] = useState<StrandedSettlements | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = useCallback(() => {
    startTransition(async () => {
      const [c, s] = await Promise.all([
        getDisputeCosts(slug, { fromISO, toISO }),
        getStrandedSettlements(slug),
      ]);
      if (c.ok) setCosts(c.data);
      else setError(c.error);
      if (s.ok) setStranded(s.data);
    });
  }, [fromISO, toISO]);

  // Seed from the parent's combined load; self-fetch only if it wasn't provided.
  useEffect(() => {
    if (preloadedCosts || preloadedStranded) {
      if (preloadedCosts) {
        if (preloadedCosts.ok) {
          setCosts(preloadedCosts.data);
          setError(null);
        } else setError(preloadedCosts.error);
      }
      if (preloadedStranded?.ok) setStranded(preloadedStranded.data);
    } else {
      load();
    }
  }, [preloadedCosts, preloadedStranded, load]);

  const sync = () => {
    startTransition(async () => {
      const res = await syncDisputeCosts(slug);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setError(null);
      setNote(
        `Synced ${res.synced} dispute${res.synced === 1 ? "" : "s"}` +
          (res.skipped > 0 ? ` · ${res.skipped} already closed and frozen` : ""),
      );
      load();
    });
  };

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-300">Dispute costs</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Vellon&apos;s own cost of chargebacks — not billed to any company.
          </p>
        </div>
        <button
          onClick={sync}
          disabled={pending}
          className="rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800/50 disabled:opacity-50"
        >
          {pending ? "…" : "Sync from Stripe"}
        </button>
      </div>

      {error && (
        <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}
      {note && !error && (
        <p className="mt-3 rounded-md border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-sm text-zinc-400">
          {note}
        </p>
      )}

      {costs && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile
              label="Net dispute cost"
              value={"−" + cad(costs.totals.netCost)}
              sub="this period"
            />
            <Tile
              label="Dispute fees"
              value={cad(costs.totals.disputeFees)}
              sub="$15 flat, never refunded"
            />
            <Tile
              label="Unrecovered processing"
              value={cad(costs.totals.processingFees)}
              sub="Stripe keeps it either way"
            />
            <Tile
              label="Disputes"
              value={String(costs.totals.count)}
              sub={
                costs.totals.openCount > 0
                  ? `${costs.totals.openCount} still open`
                  : "all closed"
              }
            />
          </div>

          {costs.totals.openCount > 0 && (
            <p className="mt-2 text-xs text-zinc-600">
              Open disputes are counted at their full cost — the money is out
              of the balance now. Stripe never refunds the $15 dispute fee, win
              or lose; winning only returns the fare and the $1.26 processing
              fee, dropping a dispute to $15.00 on the next sync.
            </p>
          )}

          {costs.recent.length > 0 && (
            <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead>
                  <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                    <th className="px-4 py-2.5 font-medium">Opened</th>
                    <th className="px-4 py-2.5 font-medium">Company</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 text-right font-medium">Fare</th>
                    <th className="px-4 py-2.5 text-right font-medium">Cost to us</th>
                  </tr>
                </thead>
                <tbody>
                  {costs.recent.map((d) => (
                    <tr key={d.id} className="border-b border-zinc-900 last:border-0">
                      <td className="px-4 py-2.5 text-zinc-400">
                        {new Date(d.openedAt).toLocaleDateString("en-CA")}
                      </td>
                      <td className="px-4 py-2.5 text-zinc-200">
                        {d.companyName ?? (
                          <span className="text-zinc-600">Unattributed</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={
                            "rounded px-1.5 py-0.5 text-xs " +
                            (d.status === "won"
                              ? "bg-emerald-950/60 text-emerald-300"
                              : d.isClosed
                                ? "bg-red-950/50 text-red-300"
                                : "bg-amber-950/50 text-amber-300")
                          }
                        >
                          {d.status.replace(/_/g, " ")}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right text-zinc-500">
                        {cad(d.disputedAmount)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-medium text-zinc-100">
                        {d.netCost === 0 ? "—" : "−" + cad(d.netCost)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {costs.totals.count === 0 && (
            <p className="mt-3 rounded-xl border border-zinc-800 px-4 py-6 text-center text-sm text-zinc-500">
              No disputes in this range. Hit &ldquo;Sync from Stripe&rdquo; if
              you&apos;re expecting some.
            </p>
          )}
        </>
      )}

      {/* Stranded settlement money. Deliberately outside the period filter —
          these are outstanding todos, not historical stats. */}
      {stranded &&
        (stranded.unrecovered.count > 0 ||
          stranded.owedToDrivers.count > 0 ||
          stranded.refundReview.count > 0) && (
          <div className="mt-4 rounded-xl border border-zinc-800 p-4">
            <p className="text-sm font-medium text-zinc-300">
              Stranded settlement money
              <span className="ml-2 text-xs font-normal text-zinc-600">
                outstanding, all time
              </span>
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <p className="text-sm text-zinc-400">Unrecovered</p>
                <p className="mt-1 text-xl font-semibold text-red-300">
                  −{cad(stranded.unrecovered.amount)}
                </p>
                <p className="mt-1 text-xs text-zinc-600">
                  {stranded.unrecovered.count} ride
                  {stranded.unrecovered.count === 1 ? "" : "s"} paid out, then
                  disputed — clawback failed. A real loss.
                </p>
              </div>
              <div>
                <p className="text-sm text-zinc-400">Owed to drivers</p>
                <p className="mt-1 text-xl font-semibold text-amber-300">
                  {cad(stranded.owedToDrivers.amount)}
                </p>
                <p className="mt-1 text-xs text-zinc-600">
                  {stranded.owedToDrivers.count} ride
                  {stranded.owedToDrivers.count === 1 ? "" : "s"} won on appeal
                  but the re-send failed. Held, not lost — we still owe it.
                </p>
              </div>
              {stranded.refundReview.count > 0 && (
                <div>
                  <p className="text-sm text-zinc-400">Refunds to review</p>
                  <p className="mt-1 text-xl font-semibold text-amber-300">
                    {cad(stranded.refundReview.amount)}
                  </p>
                  <p className="mt-1 text-xs text-zinc-600">
                    {stranded.refundReview.count} ride
                    {stranded.refundReview.count === 1 ? "" : "s"} refunded outside
                    the Refunds flow — decide who absorbs it and claw back manually
                    in Stripe.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
    </section>
  );
}

function Tile({
  label,
  value,
  sub,
  dot,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  dot?: string;
  accent?: boolean;
}) {
  return (
    <div className={card}>
      <div className="flex items-center gap-1.5">
        {dot && (
          <span
            className="inline-block h-2 w-2 rounded-full"
            style={{ background: dot }}
          />
        )}
        <p className="text-sm text-zinc-400">{label}</p>
      </div>
      <p
        className={
          "mt-2 text-2xl font-semibold " +
          (accent ? "text-accent" : "text-zinc-100")
        }
      >
        {value}
      </p>
      {sub && <p className="mt-1 text-xs text-zinc-600">{sub}</p>}
    </div>
  );
}

// ── Rides / Deliveries ──────────────────────────────────────────────
// Vellon's fees split by service type (mgcj ops_fee_breakdown). Trip fees are
// the same money as the tiles above, broken down; cancellation fees are card,
// Vellon's flat fee only. Old-path refund losses aren't split by type, so the
// two totals can sit below the headline by exactly that amount.
function ServiceSplitSection({ rev }: { rev: RevenueSummary }) {
  if (!rev.byService) {
    return (
      <section>
        <h2 className="text-sm font-semibold text-zinc-300">Rides / Deliveries</h2>
        <p className="mt-3 rounded-md border border-amber-900/50 bg-amber-950/30 px-3 py-2 text-sm text-amber-300">
          This project doesn&apos;t have the fee report yet (mgcj migration
          20261208080000_ops_fee_breakdown.sql). Cancellation fees are missing from the totals above.
        </p>
      </section>
    );
  }
  const { ride, delivery } = rev.byService;
  const money = (n: number) => formatMoney(n, rev.currency);
  const rows: { label: string; key: keyof ServiceFees; money?: boolean; note?: string }[] = [
    { label: "Trips", key: "trips" },
    { label: "% fee", key: "percentFee", money: true },
    { label: "Booking / courier fee", key: "flatFee", money: true, note: "deliveries include Priority" },
    { label: "of which Priority", key: "priorityFee", money: true },
    { label: "Cancellation fees", key: "cancelFee", money: true },
    { label: "Fees returned", key: "feeReturned", money: true },
  ];
  const fmt = (v: number, isMoney?: boolean) => (isMoney ? money(v) : v.toLocaleString());
  const deliveryCompanies = rev.byCompanyService.filter((c) => c.delivery !== 0 || c.deliveries > 0);
  return (
    <section>
      <h2 className="text-sm font-semibold text-zinc-300">Rides / Deliveries</h2>
      <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
        <table className="w-full min-w-[520px] text-left text-sm">
          <thead>
            <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
              <th className="px-4 py-2.5 font-medium"></th>
              <th className="px-4 py-2.5 text-right font-medium">Rides</th>
              <th className="px-4 py-2.5 text-right font-medium">Deliveries</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-zinc-900">
                <td className="px-4 py-2 text-zinc-400">
                  {r.label}
                  {r.note && <span className="ml-1.5 text-xs text-zinc-600">({r.note})</span>}
                </td>
                <td className="px-4 py-2 text-right text-zinc-400">
                  {r.key === "priorityFee" ? "—" : fmt(ride[r.key], r.money)}
                </td>
                <td className="px-4 py-2 text-right text-zinc-400">
                  {fmt(delivery[r.key], r.money)}
                  {r.key === "priorityFee" && delivery.priorityTrips > 0 && (
                    <span className="ml-1.5 text-xs text-zinc-600">({delivery.priorityTrips})</span>
                  )}
                </td>
              </tr>
            ))}
            <tr className="border-b border-zinc-900">
              <td className="px-4 py-2 text-zinc-400">Returned to sender · left with company</td>
              <td className="px-4 py-2 text-right text-zinc-600">—</td>
              <td className="px-4 py-2 text-right text-zinc-400">
                {delivery.returned} · {delivery.kept}
              </td>
            </tr>
            <tr>
              <td className="px-4 py-2.5 font-medium text-zinc-200">Total fees</td>
              <td className="px-4 py-2.5 text-right font-medium text-zinc-100">{money(ride.total)}</td>
              <td className="px-4 py-2.5 text-right font-medium text-zinc-100">{money(delivery.total)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      {deliveryCompanies.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                <th className="px-4 py-2.5 font-medium">Company</th>
                <th className="px-4 py-2.5 text-right font-medium">Ride fees</th>
                <th className="px-4 py-2.5 text-right font-medium">Delivery fees</th>
                <th className="px-4 py-2.5 text-right font-medium">Deliveries</th>
              </tr>
            </thead>
            <tbody>
              {deliveryCompanies.map((c) => (
                <tr key={c.companyId} className="border-b border-zinc-900 last:border-0">
                  <td className="px-4 py-2.5 text-zinc-200">{c.companyName}</td>
                  <td className="px-4 py-2.5 text-right text-zinc-400">{money(c.ride)}</td>
                  <td className="px-4 py-2.5 text-right text-zinc-400">{money(c.delivery)}</td>
                  <td className="px-4 py-2.5 text-right text-zinc-500">{c.deliveries}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rev.totals.refunds > 0 && (
        <p className="mt-2 text-xs text-zinc-600">
          {money(rev.totals.refunds)} of older refund losses isn&apos;t split by type and is only in the headline.
        </p>
      )}
    </section>
  );
}

// Round a scale max up to a "clean" step (1/2/2.5/5/10 × a power of ten) so
// axis ticks read as real numbers, not fractions of whatever the biggest bar happened to be.
function niceCeil(n: number): number {
  if (n <= 0) return 100;
  const magnitude = Math.pow(10, Math.floor(Math.log10(n)));
  const residual = n / magnitude;
  const step = [1, 2, 2.5, 5, 10].find((s) => s >= residual) ?? 10;
  return step * magnitude;
}

// ── Monthly fee trend: stacked bars (cash + card) with axis + hover tooltip ──
function FeeTrend({
  data,
  currency,
}: {
  data: RevenueSummary["byMonth"];
  currency: string;
}) {
  const money = (n: number) => formatMoney(n, currency);
  const [hover, setHover] = useState<number | null>(null);
  const niceMax = niceCeil(Math.max(1, ...data.map((d) => d.totalFee)));
  const ticks = [niceMax, (niceMax * 3) / 4, niceMax / 2, niceMax / 4, 0];
  const PLOT_H = 208; // px — matches h-52 below

  if (data.length === 0) return null;

  return (
    <section>
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-zinc-300">
          Platform fees over time
        </h2>
        <div className="flex items-center gap-4 text-xs text-zinc-400">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full" style={{ background: CARD }} />
            Card
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full" style={{ background: CASH }} />
            Cash
          </span>
        </div>
      </div>

      <div className="mt-4 flex gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
        {/* y-axis ticks */}
        <div
          className="flex shrink-0 flex-col justify-between text-right text-[10px] tabular-nums text-zinc-600"
          style={{ height: PLOT_H }}
        >
          {ticks.map((t) => (
            <span key={t}>{formatMoney(t, currency, 0)}</span>
          ))}
        </div>

        <div className="relative min-w-0 flex-1">
          {/* gridlines — hairline, recessive, one step off the surface */}
          <div
            className="absolute inset-x-0 top-0 flex flex-col justify-between"
            style={{ height: PLOT_H }}
          >
            {ticks.map((t) => (
              <div key={t} className="border-t border-zinc-800/60" />
            ))}
          </div>

          <div className="relative flex items-end gap-1" style={{ height: PLOT_H }}>
            {data.map((d, i) => {
              // Pixel heights, not percentages — the stack wrapper below has
              // no explicit height of its own (it sizes to content), so a
              // percentage height on its children resolves against nothing
              // and renders at 0px. Anchoring to PLOT_H sidesteps that.
              const cardHpx = d.cardFee > 0 ? Math.max((d.cardFee / niceMax) * PLOT_H, 2) : 0;
              const cashHpx = d.cashFee > 0 ? Math.max((d.cashFee / niceMax) * PLOT_H, 2) : 0;
              const active = hover === i;
              const hasCard = d.cardFee > 0;
              const hasCash = d.cashFee > 0;
              return (
                <div
                  key={d.month}
                  className="group relative flex h-full flex-1 flex-col justify-end"
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                >
                  {d.totalFee > 0 && (
                    <div className="pointer-events-none mb-1 text-center text-[10px] tabular-nums text-zinc-300">
                      {money(d.totalFee)}
                    </div>
                  )}
                  {/* capped-width stacked column: card (free end, rounded) on
                      top, cash on the baseline (square) — 2px surface gap between */}
                  <div className="mx-auto flex w-full max-w-[22px] flex-col items-stretch justify-end">
                    {hasCard && (
                      <div
                        style={{
                          height: `${cardHpx}px`,
                          background: CARD,
                          opacity: active || hover === null ? 1 : 0.5,
                        }}
                        className="rounded-t-[4px]"
                      />
                    )}
                    {hasCash && (
                      <div
                        style={{
                          height: `${cashHpx}px`,
                          background: CASH,
                          marginTop: hasCard ? 2 : 0,
                          opacity: active || hover === null ? 1 : 0.5,
                        }}
                        className={hasCard ? "" : "rounded-t-[4px]"}
                      />
                    )}
                  </div>

                  {active && (
                    <div className="pointer-events-none absolute -top-2 left-1/2 z-10 w-36 -translate-x-1/2 -translate-y-full rounded-lg border border-zinc-700 bg-zinc-950 p-2.5 text-xs shadow-xl">
                      <p className="font-medium text-zinc-200">{monthLabel(d.month)}</p>
                      <div className="mt-1.5 space-y-1">
                        <Row color={CARD} label="Card" value={money(d.cardFee)} />
                        <Row color={CASH} label="Cash" value={money(d.cashFee)} />
                        <div className="mt-1 flex justify-between border-t border-zinc-800 pt-1 text-zinc-300">
                          <span>Total</span>
                          <span className="tabular-nums">{money(d.totalFee)}</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* baseline — solid, one step brighter than the gridlines */}
          <div className="border-t border-zinc-700" />

          <div className="mt-1.5 flex gap-1">
            {data.map((d) => (
              <div key={d.month} className="flex-1 text-center text-[10px] text-zinc-500">
                {monthLabel(d.month)}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function Row({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center justify-between text-zinc-400">
      <span className="flex items-center gap-1.5">
        <span className="h-2 w-2 rounded-full" style={{ background: color }} />
        {label}
      </span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}

// ── Cash invoices ──────────────────────────────────────────────────
const STATUS_STYLE: Record<Invoice["status"], string> = {
  draft: "border-zinc-700 bg-zinc-800/40 text-zinc-300",
  sent: "border-blue-900/40 bg-blue-950/30 text-blue-300",
  paid: "border-emerald-900/40 bg-emerald-950/30 text-emerald-300",
  void: "border-zinc-800 bg-zinc-900 text-zinc-600 line-through",
};

function InvoiceSection({ slug }: { slug: string }) {
  const [month, setMonth] = useState(() => {
    const n = new Date();
    // Default to last completed month.
    const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1));
    return monthKey(d);
  });
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const refresh = useCallback((m: string) => {
    startTransition(async () => {
      const res = await listInvoices(slug, { month: m });
      if (res.ok) {
        setInvoices(res.data);
        setError(null);
      } else setError(res.error);
    });
  }, []);

  useEffect(() => {
    refresh(month);
  }, [month, refresh]);

  const generate = () => {
    startTransition(async () => {
      const res = await generateInvoices(slug, { month });
      if (res.ok) {
        setInvoices(res.data);
        setError(null);
      } else setError(res.error);
    });
  };

  const setStatus = (id: string, status: Invoice["status"]) => {
    startTransition(async () => {
      const res = await updateInvoiceStatus(slug, { id, status });
      if (res.ok) refresh(month);
      else setError(res.error);
    });
  };

  const send = (id: string) => {
    startTransition(async () => {
      const res = await sendInvoice(slug, { id });
      if (res.ok) refresh(month);
      else setError(res.error);
    });
  };

  // Generates (or regenerates) the PDF and opens it — works before sending
  // (preview what will go out) and regardless of whether the company has a
  // billing email on file (manual-delivery fallback).
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const preview = (id: string) => {
    setPreviewingId(id);
    startTransition(async () => {
      const res = await previewInvoicePdf(slug, { id });
      if (res.ok) window.open(res.url, "_blank");
      else setError(res.error);
      setPreviewingId(null);
    });
  };

  // The month's documents as Generate would make them, opened without saving
  // anything — the one invoice action a dev spoke allows.
  // Shown as links, not opened: a month can hold several companies and a
  // browser lets a click open one tab at most.
  const [previews, setPreviews] = useState<{ label: string; url: string }[]>([]);
  useEffect(() => {
    setPreviews((old) => {
      old.forEach((p) => URL.revokeObjectURL(p.url));
      return [];
    });
  }, [month]);
  const previewMonth = () => {
    startTransition(async () => {
      const res = await previewInvoices(slug, { month });
      if (!res.ok) return setError(res.error);
      if (res.data.length === 0) return setError("Nothing to invoice for this month.");
      setError(null);
      setPreviews((old) => {
        old.forEach((p) => URL.revokeObjectURL(p.url));
        return res.data.map((d) => {
          const bytes = Uint8Array.from(atob(d.pdfBase64), (c) => c.charCodeAt(0));
          return {
            label: `${d.companyName} — ${d.invoiceNumber}`,
            url: URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })),
          };
        });
      });
    });
  };

  // TWO figures, named apart on purpose. `amount_due` is the platform FEE and
  // is what the revenue rollup treats as revenue; the payable figure on a taxed
  // invoice is fee + tax, which is a receivable and not revenue. A single
  // ambiguous "total" is how one of those silently becomes the other.
  const totals = useMemo(() => {
    // One line per currency: receivables in different currencies are never added.
    const live = invoices.filter((i) => i.status !== "void");
    return sortCurrencies((live.length > 0 ? live : invoices).map((i) => i.currency)).map((currency) => {
      const own = live.filter((i) => i.currency === currency);
      const fee = own.reduce((s, i) => s + Number(i.amount_due), 0);
      const tax = own.reduce((s, i) => s + Number(i.tax_amount ?? 0), 0);
      return { currency, fee, tax, receivable: fee + tax };
    });
  }, [invoices]);

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-zinc-300">
          Monthly cash invoices
        </h2>
        <div className="flex items-center gap-2">
          <input
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-sm text-zinc-200"
          />
          <button
            onClick={previewMonth}
            disabled={pending}
            title="Opens each company's PDF for this month. Nothing is saved or sent."
            className="rounded-md border border-zinc-700 px-3 py-1.5 text-sm font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
          >
            Preview (not saved)
          </button>
          <button
            onClick={generate}
            disabled={pending}
            className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {pending ? "…" : "Generate / refresh drafts"}
          </button>
        </div>
      </div>
      <p className="mt-1 text-xs text-zinc-600">
        Bills each company the platform fee on their <em>cash</em> rides for the
        month. Regenerating updates drafts only — sent/paid invoices are locked.
      </p>

      {error && (
        <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {previews.length > 0 && (
        <div className="mt-3 rounded-md border border-zinc-800 px-3 py-2 text-sm text-zinc-300">
          <p className="text-xs text-zinc-500">Previews for this month — nothing was saved or sent.</p>
          <ul className="mt-1 space-y-1">
            {previews.map((p) => (
              <li key={p.url}>
                <a href={p.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  {p.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead>
            <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
              <th className="px-4 py-2.5 font-medium">Company</th>
              <th className="px-4 py-2.5 text-right font-medium">Cash fares</th>
              <th className="px-4 py-2.5 text-right font-medium">Rate</th>
              <th className="px-4 py-2.5 text-right font-medium">Amount due</th>
              <th className="px-4 py-2.5 font-medium">Status</th>
              <th className="px-4 py-2.5 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {invoices.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-zinc-500">
                  No invoices for {monthLabel(month + "-01")}. Click generate to
                  create drafts from cash rides.
                </td>
              </tr>
            )}
            {invoices.map((inv) => (
              <tr key={inv.id} className="border-b border-zinc-900 last:border-0">
                <td className="px-4 py-2.5 text-zinc-200">{inv.company_name}</td>
                <td className="px-4 py-2.5 text-right text-zinc-400">
                  {formatMoney(Number(inv.cash_fares_total), inv.currency)}
                  <span className="ml-1 text-xs text-zinc-600">
                    ({inv.ride_count})
                  </span>
                </td>
                <td className="px-4 py-2.5 text-right text-zinc-500">
                  {Number(inv.fee_percent)}%
                </td>
                <td className="px-4 py-2.5 text-right font-medium text-zinc-100">
                  {formatMoney(Number(inv.total_due ?? inv.amount_due), inv.currency)}
                  {inv.tax_amount != null && Number(inv.tax_amount) > 0 && (
                    <span className="block text-xs font-normal text-zinc-600">
                      incl. {formatMoney(Number(inv.tax_amount), inv.currency)} {inv.tax_label ?? "tax"}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5">
                  <span
                    className={
                      "inline-block rounded-full border px-2 py-0.5 text-xs " +
                      STATUS_STYLE[inv.status]
                    }
                  >
                    {inv.status}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-right">
                  <div className="flex justify-end gap-1.5">
                    <ActBtn onClick={() => preview(inv.id)} muted>
                      {previewingId === inv.id ? "…" : "Preview / Download PDF"}
                    </ActBtn>
                    {inv.status === "draft" &&
                      (inv.currency === "CAD" ? (
                        <ActBtn onClick={() => send(inv.id)}>Send invoice</ActBtn>
                      ) : (
                        <span
                          className="self-center text-xs text-zinc-500"
                          title="There is no way yet for a company outside Canada to pay an invoice."
                        >
                          Sending not available
                        </span>
                      ))}
                    {inv.status === "sent" && inv.on_tab && (
                      <Link href={`/${slug}/tab/${inv.company_id}`} className="self-center text-xs text-accent hover:underline">
                        Record a payment on the tab
                      </Link>
                    )}
                    {inv.status === "sent" && !inv.on_tab && (
                      <ActBtn onClick={() => setStatus(inv.id, "paid")}>
                        Mark paid
                      </ActBtn>
                    )}
                    {inv.status !== "void" && inv.status !== "paid" && (
                      <ActBtn onClick={() => setStatus(inv.id, "void")} muted>
                        Void
                      </ActBtn>
                    )}
                    {inv.status === "void" && (
                      <ActBtn onClick={() => setStatus(inv.id, "draft")} muted>
                        Restore
                      </ActBtn>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
          {invoices.length > 0 && (
            <tfoot>
              {totals.map((t) => (
                <tr key={t.currency} className="border-t border-zinc-800 text-sm">
                  <td className="px-4 py-2.5 text-zinc-500" colSpan={3}>
                    Receivable this month (excl. void)
                    {totals.length > 1 && ` · ${t.currency}`}
                    {t.tax > 0 && (
                      <span className="block text-xs text-zinc-600">
                        Fee revenue {formatMoney(t.fee, t.currency)} + tax {formatMoney(t.tax, t.currency)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold text-accent">
                    {formatMoney(t.receivable, t.currency)}
                  </td>
                  <td colSpan={2} />
                </tr>
              ))}
            </tfoot>
          )}
        </table>
      </div>
    </section>
  );
}

function ActBtn({
  children,
  onClick,
  muted,
}: {
  children: React.ReactNode;
  onClick: () => void;
  muted?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={
        "rounded-md border px-2.5 py-1 text-xs " +
        (muted
          ? "border-zinc-800 text-zinc-500 hover:bg-zinc-800/40"
          : "border-zinc-700 text-zinc-300 hover:bg-zinc-800/50")
      }
    >
      {children}
    </button>
  );
}

// ── Refunds by reason ───────────────────────────────────────────────
// The blended "refunds netted out of fees" figure on the KPI row, broken out by
// WHY — so platform mistakes (a signal to fix) read separately from goodwill (a
// deliberate spend). Vellon's own cost of refunds, parallel to Dispute costs.
const REASON_META: Record<
  RefundReasonKey,
  { label: string; dot: string; note: string }
> = {
  platform_mistake: {
    label: "Platform mistake",
    dot: "#e5484d",
    note: "Vellon absorbs — a signal worth fixing",
  },
  goodwill: {
    label: "Goodwill",
    dot: "#c99a3a",
    note: "Vellon absorbs — deliberate spend",
  },
  driver_fault: {
    label: "Driver / company at fault",
    dot: "#199e70",
    note: "recovered via clawback — only the Stripe fee sticks (unless it failed)",
  },
  uncategorized: {
    label: "Uncategorized",
    dot: "#8a8f98",
    note: "refunded out-of-band, no reason recorded",
  },
};

function RefundsByReasonSection({
  slug,
  fromISO,
  toISO,
  preloaded,
}: {
  slug: string;
  fromISO: string;
  toISO: string;
  preloaded: RefundsResult | null;
}) {
  const [data, setData] = useState<RefundsByReason | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = useCallback(() => {
    startTransition(async () => {
      const res = await getRefundsByReason(slug, { fromISO, toISO });
      if (res.ok) {
        setData(res.data);
        setError(null);
      } else setError(res.error);
    });
  }, [fromISO, toISO]);

  // Seed from the parent's combined load; self-fetch only if it wasn't provided.
  useEffect(() => {
    if (preloaded) {
      if (preloaded.ok) {
        setData(preloaded.data);
        setError(null);
      } else setError(preloaded.error);
    } else {
      load();
    }
  }, [preloaded, load]);

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-zinc-300">Refunds by reason</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            What Vellon absorbed on refunds, and why — bucketed by refund date.
          </p>
        </div>
        {pending && <span className="text-xs text-zinc-600">…</span>}
      </div>

      {error && (
        <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}

      {data && data.totals.count === 0 && !error && (
        <p className="mt-3 rounded-xl border border-zinc-800 px-4 py-6 text-center text-sm text-zinc-500">
          No refunds in this range.
        </p>
      )}

      {data && data.totals.count > 0 && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile
              label="Absorbed by Vellon"
              value={"−" + cad(data.totals.absorbed)}
              accent
              sub="net of driver/company clawbacks"
            />
            <Tile
              label="Gross refunded"
              value={cad(data.totals.grossRefunded)}
              sub="total paid back to passengers"
            />
            <Tile
              label="Clawed back"
              value={cad(data.totals.clawedBack)}
              dot="#199e70"
              sub="recovered from drivers/companies"
            />
            <Tile
              label="Refunds"
              value={String(data.totals.count)}
              sub="in this range"
            />
          </div>

          <p className="mt-2 text-xs text-zinc-600">
            &ldquo;Absorbed&rdquo; is Vellon&apos;s real loss — the refund minus
            the clawback <em>and</em> minus the platform fee, which the passenger
            paid inside the fare and got back, a wash. So it&apos;s less than
            gross minus clawback, and a fully clawed-back driver-fault refund
            nets to just the Stripe fee.
          </p>

          {/* By reason — Gross and Absorbed only; clawback lives in the tile
              above, since gross − clawed does NOT equal absorbed (the fee is
              also netted out) and adjacent columns shouldn't imply it does. */}
          <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                  <th className="px-4 py-2.5 font-medium">Reason</th>
                  <th className="px-4 py-2.5 text-right font-medium">Refunds</th>
                  <th className="px-4 py-2.5 text-right font-medium">Gross</th>
                  <th className="px-4 py-2.5 text-right font-medium">Vellon absorbed</th>
                </tr>
              </thead>
              <tbody>
                {data.byReason.map((r) => (
                  <tr key={r.reason} className="border-b border-zinc-900 last:border-0">
                    <td className="px-4 py-2.5">
                      <span className="flex items-center gap-2 text-zinc-200">
                        <span
                          className="inline-block h-2 w-2 rounded-full"
                          style={{ background: REASON_META[r.reason].dot }}
                        />
                        {REASON_META[r.reason].label}
                      </span>
                      <span className="ml-4 text-xs text-zinc-600">
                        {REASON_META[r.reason].note}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right text-zinc-500">{r.count}</td>
                    <td className="px-4 py-2.5 text-right text-zinc-400">
                      {cad(r.grossRefunded)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-medium text-zinc-100">
                      {r.absorbed === 0 ? "—" : "−" + cad(r.absorbed)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-zinc-800 text-sm">
                  <td className="px-4 py-2.5 text-zinc-500">All reasons</td>
                  <td className="px-4 py-2.5 text-right text-zinc-500">
                    {data.totals.count}
                  </td>
                  <td className="px-4 py-2.5 text-right text-zinc-400">
                    {cad(data.totals.grossRefunded)}
                  </td>
                  <td className="px-4 py-2.5 text-right font-semibold text-accent">
                    {"−" + cad(data.totals.absorbed)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* By company — only where Vellon actually absorbed something */}
          {data.byCompany.some((c) => c.absorbed > 0) && (
            <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {data.byCompany
                .filter((c) => c.absorbed > 0)
                .map((c) => (
                  <div
                    key={c.companyId}
                    className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2"
                  >
                    <span className="truncate text-sm text-zinc-300">{c.companyName}</span>
                    <span className="ml-2 shrink-0 text-sm font-medium text-zinc-100">
                      −{cad(c.absorbed)}
                    </span>
                  </div>
                ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ── Refunds ─────────────────────────────────────────────────────────
// Look up a passenger's completed card rides and issue a refund after
// investigating a complaint. Only for the few rides charged on Vellon's own
// account before direct charges; Vellon absorbs every refund it issues here.
// A direct charge is refunded by the company from its dashboard.
const REASON_OPTIONS: {
  value: RefundReason;
  label: string;
  blurb: string;
}[] = [
  {
    value: "platform_mistake",
    label: "Platform mistake",
    blurb: "Vellon absorbs it — the driver keeps their payout.",
  },
  {
    value: "goodwill",
    label: "Goodwill gesture",
    blurb: "Vellon absorbs it — the driver keeps their payout.",
  },
];

function fmtDate(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-CA", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function RefundSection({ slug }: { slug: string }) {
  const [phone, setPhone] = useState("");
  const [rides, setRides] = useState<RefundableRide[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [active, setActive] = useState<RefundableRide | null>(null); // ride being refunded
  // Returning a fee moves money, so it takes two presses: the first arms the
  // row, the second sends it.
  const [armedFee, setArmedFee] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const search = useCallback(() => {
    setError(null);
    setNote(null);
    startTransition(async () => {
      const res = await searchRefundableRides(slug, { phone });
      if (res.ok) setRides(res.data);
      else setError(res.error);
    });
  }, [phone]);

  const returnFee = (r: RefundableRide) => {
    setError(null);
    setNote(null);
    startTransition(async () => {
      const res = await returnVellonFee(slug, { rideId: r.id });
      setArmedFee(null);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setNote(
        `Returned ${formatMoney(res.returnedCents / 100, r.currency)} to ${r.companyName}` +
          (res.taxCents > 0 ? ` (includes ${formatMoney(res.taxCents / 100, r.currency)} tax).` : "."),
      );
      const again = await searchRefundableRides(slug, { phone });
      if (again.ok) setRides(again.data);
    });
  };

  return (
    <section>
      <h2 className="text-sm font-semibold text-zinc-300">Refunds</h2>
      <p className="mt-1 text-xs text-zinc-500">
        Look up a passenger&apos;s completed card rides by phone and issue a
        refund. Cash rides aren&apos;t refundable here — they&apos;re invoiced
        monthly. A fare charged on the company&apos;s own Stripe account is the
        company&apos;s to refund; what Vellon can give back on it is its own fee.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && search()}
          placeholder="Passenger phone (e.g. 902 555 0134)"
          className="w-64 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-sm text-zinc-200 placeholder:text-zinc-600 focus:border-zinc-500 focus:outline-none"
        />
        <button
          onClick={search}
          disabled={pending}
          className="rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800/50 disabled:opacity-50"
        >
          {pending ? "…" : "Search"}
        </button>
      </div>

      {error && (
        <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}
      {note && (
        <p className="mt-3 rounded-md border border-emerald-900/50 bg-emerald-950/40 px-3 py-2 text-sm text-emerald-300">
          {note}
        </p>
      )}

      {rides && rides.length === 0 && (
        <p className="mt-3 text-sm text-zinc-500">
          No completed card rides for that number.
        </p>
      )}

      {rides && rides.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-xl border border-zinc-800">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                <th className="px-4 py-2.5 font-medium">Date</th>
                <th className="px-4 py-2.5 font-medium">Company</th>
                <th className="px-4 py-2.5 font-medium">Driver</th>
                <th className="px-4 py-2.5 text-right font-medium">Fare</th>
                <th className="px-4 py-2.5 text-right font-medium">Refunded</th>
                <th className="px-4 py-2.5 text-right font-medium"></th>
              </tr>
            </thead>
            <tbody>
              {rides.map((r) => (
                <tr key={r.id} className="border-b border-zinc-900 last:border-0">
                  <td className="px-4 py-2.5 text-zinc-300">{fmtDate(r.completedAt)}</td>
                  <td className="px-4 py-2.5 text-zinc-300">{r.companyName}</td>
                  <td className="px-4 py-2.5 text-zinc-400">{r.driverName ?? "—"}</td>
                  <td className="px-4 py-2.5 text-right text-zinc-200">
                    {r.fareFinal != null ? formatMoney(r.fareFinal, r.currency) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-right text-zinc-400">
                    {r.refundedCents > 0 ? formatMoney(r.refundedCents / 100, r.currency) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {r.refundable ? (
                      <button
                        onClick={() => setActive(r)}
                        className="rounded-md border border-amber-800/60 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-950/40"
                      >
                        Refund
                      </button>
                    ) : r.feeCents != null ? (
                      r.feeReturnedAt ? (
                        <span className="text-xs text-zinc-500">
                          Fee returned {fmtDate(r.feeReturnedAt)} ({formatMoney(r.feeCents / 100, r.currency)})
                        </span>
                      ) : armedFee === r.id ? (
                        <span className="inline-flex items-center gap-2">
                          <button
                            onClick={() => returnFee(r)}
                            disabled={pending}
                            className="rounded-md border border-amber-700 bg-amber-950/40 px-2.5 py-1 text-xs text-amber-200 hover:bg-amber-950/70 disabled:opacity-50"
                          >
                            {pending ? "…" : `Confirm: return ${formatMoney(r.feeCents / 100, r.currency)}`}
                          </button>
                          <button
                            onClick={() => setArmedFee(null)}
                            disabled={pending}
                            className="text-xs text-zinc-500 hover:text-zinc-300"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          onClick={() => setArmedFee(r.id)}
                          title={
                            r.feeTaxCents > 0
                              ? `Vellon's fee ${formatMoney((r.feeCents - r.feeTaxCents) / 100, r.currency)} + ${formatMoney(r.feeTaxCents / 100, r.currency)} tax, back to the company. The passenger's fare is not touched.`
                              : "Vellon's fee, back to the company. The passenger's fare is not touched."
                          }
                          className="rounded-md border border-amber-800/60 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-950/40"
                        >
                          Return Vellon&apos;s fee
                        </button>
                      )
                    ) : (
                      <span className="text-xs text-zinc-600" title={r.blockedReason ?? ""}>
                        {r.blockedReason ?? "—"}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {active && (
        <RefundModal
          slug={slug}
          ride={active}
          onClose={() => setActive(null)}
          onDone={(msg) => {
            setActive(null);
            setNote(msg);
            search(); // refresh so the row reflects the new refunded total
          }}
        />
      )}
    </section>
  );
}

function RefundModal({
  slug,
  ride,
  onClose,
  onDone,
}: {
  slug: string;
  ride: RefundableRide;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const remainingCents = (ride.chargedCents ?? 0) - ride.refundedCents;
  const [mode, setMode] = useState<"full" | "partial">("full");
  const [dollars, setDollars] = useState("");
  const [reason, setReason] = useState<RefundReason | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const partialCents =
    mode === "partial" ? Math.round(parseFloat(dollars || "0") * 100) : remainingCents;
  const amountCents = mode === "full" ? remainingCents : partialCents;
  const amountValid = amountCents > 0 && amountCents <= remainingCents;

  const submit = () => {
    if (!reason) {
      setError("Pick a reason.");
      return;
    }
    if (!amountValid) {
      setError(`Enter an amount between $0.01 and ${cad(remainingCents / 100)}.`);
      return;
    }
    setError(null);
    startTransition(async () => {
      const res = await refundRide(slug, {
        rideId: ride.id,
        amountCents: mode === "full" ? undefined : amountCents,
        reason,
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      onDone(
        `Refunded ${cad(res.amountCents / 100)} — absorbed by Vellon.`,
      );
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-base font-semibold text-zinc-100">Refund ride</h3>
        <p className="mt-1 text-xs text-zinc-500">
          {ride.companyName} · {ride.passengerName ?? ride.passengerPhone ?? "passenger"} ·{" "}
          {fmtDate(ride.completedAt)}
        </p>
        <p className="mt-2 text-sm text-zinc-400">
          Fare {ride.fareFinal != null ? cad(ride.fareFinal) : "—"}
          {ride.refundedCents > 0 && (
            <> · already refunded {cad(ride.refundedCents / 100)}</>
          )}
          <> · up to {cad(remainingCents / 100)} refundable</>
        </p>

        {/* Amount */}
        <div className="mt-4">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Amount</p>
          <div className="mt-2 flex gap-2">
            <button
              onClick={() => setMode("full")}
              className={
                "rounded-md border px-3 py-1.5 text-sm " +
                (mode === "full"
                  ? "border-zinc-500 bg-zinc-800 text-zinc-100"
                  : "border-zinc-800 text-zinc-400 hover:bg-zinc-800/40")
              }
            >
              Full ({cad(remainingCents / 100)})
            </button>
            <button
              onClick={() => setMode("partial")}
              className={
                "rounded-md border px-3 py-1.5 text-sm " +
                (mode === "partial"
                  ? "border-zinc-500 bg-zinc-800 text-zinc-100"
                  : "border-zinc-800 text-zinc-400 hover:bg-zinc-800/40")
              }
            >
              Partial
            </button>
            {mode === "partial" && (
              <div className="relative flex-1">
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-zinc-500">
                  $
                </span>
                <input
                  autoFocus
                  value={dollars}
                  onChange={(e) => setDollars(e.target.value)}
                  placeholder="0.00"
                  inputMode="decimal"
                  className="w-full rounded-md border border-zinc-700 bg-zinc-900 py-1.5 pl-6 pr-2 text-sm text-zinc-200 focus:border-zinc-500 focus:outline-none"
                />
              </div>
            )}
          </div>
        </div>

        {/* Reason */}
        <div className="mt-4">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Reason</p>
          <div className="mt-2 space-y-1.5">
            {REASON_OPTIONS.map((o) => (
              <button
                key={o.value}
                onClick={() => setReason(o.value)}
                className={
                  "flex w-full flex-col items-start rounded-md border px-3 py-2 text-left " +
                  (reason === o.value
                    ? "border-zinc-500 bg-zinc-800/60"
                    : "border-zinc-800 hover:bg-zinc-800/30")
                }
              >
                <span className="text-sm text-zinc-200">{o.label}</span>
                <span className="text-xs text-zinc-500">{o.blurb}</span>
              </button>
            ))}
          </div>
        </div>

        {error && (
          <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800/50"
          >
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={pending || !reason || !amountValid}
            className="rounded-md border border-amber-700 bg-amber-900/30 px-3 py-1.5 text-sm text-amber-200 hover:bg-amber-900/50 disabled:opacity-50"
          >
            {pending ? "Refunding…" : `Refund ${amountValid ? cad(amountCents / 100) : ""}`}
          </button>
        </div>
      </div>
    </div>
  );
}
