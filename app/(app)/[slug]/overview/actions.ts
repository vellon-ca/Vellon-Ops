"use server";

import { requirePlatformOwner } from "@/lib/auth/guard";
import { listCompanies } from "@/app/(app)/[slug]/onboarding/actions";
import { getHealth } from "@/app/(app)/[slug]/health/actions";
import { getRevenue } from "@/app/(app)/[slug]/revenue/actions";

// Month bounds as UTC month STARTS. ops_revenue reads them as month LABELS and
// buckets each ride by its company's LOCAL month (mgcj 20261024020000), so
// these must stay first-of-month instants; a mid-month bound is truncated.
function thisMonthRange() {
  const n = new Date();
  const from = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
  const to = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1));
  return { fromISO: from.toISOString(), toISO: to.toISOString() };
}
function sixMonthRange() {
  const n = new Date();
  const from = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 5, 1));
  const to = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1));
  return { fromISO: from.toISOString(), toISO: to.toISOString() };
}
function lastMonthKey(): string {
  const n = new Date();
  const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

// Same staleness heuristic as the Health dashboard (every-minute or */N jobs).
function stalled(schedule: string, lastRun: string | null, active: boolean): boolean {
  if (!active || !lastRun) return false;
  const s = schedule.trim();
  let interval: number | null = null;
  if (/^\* \* \* \* \*$/.test(s)) interval = 1;
  else {
    const m = /^\*\/(\d+) \* \* \* \*$/.exec(s);
    if (m) interval = Number(m[1]);
  }
  if (interval === null) return false;
  const ageMin = (Date.now() - new Date(lastRun).getTime()) / 60_000;
  return ageMin > Math.max(interval * 3, 10);
}

export type Overview = {
  generatedAt: string;
  companies: {
    total: number;
    ready: number;
    attention: { name: string; issue: string }[];
  };
  revenue: {
    available: boolean;
    mtdFee: number;
    mtdCard: number;
    mtdCash: number;
    mtdRides: number;
    prevFee: number;
    spark: { month: string; fee: number }[];
    // Empty with only Canadian companies. Otherwise the exact fee per currency.
    // The headline figures above are then everything converted to CAD
    // (converted = true), or CAD alone if the rates could not be read.
    perCurrency: { currency: string; fee: number }[];
    converted: boolean;
    perCompany: Record<string, { fee: number; rides: number }>;
  };
  health: {
    available: boolean;
    status: "ok" | "warn" | "bad";
    detectorsFiring: number;
    cronIssues: number;
  };
  portfolio: {
    companyId: string;
    name: string;
    currency: string;
    onboardStatus: "needs_setup" | "cash_ready" | "fully_ready";
    stripeReady: boolean;
    mtdFee: number;
    mtdRides: number;
  }[];
};

export async function getOverview(
  slug: string,
): Promise<{ ok: true; data: Overview } | { ok: false; error: string }> {
  await requirePlatformOwner();

  const { fromISO: mFrom, toISO: mTo } = thisMonthRange();
  const { fromISO: sFrom, toISO: sTo } = sixMonthRange();

  const [companiesRes, healthRes, revMonthRes, revSixRes] = await Promise.all([
    listCompanies(slug),
    getHealth(slug),
    getRevenue(slug, { fromISO: mFrom, toISO: mTo }),
    getRevenue(slug, { fromISO: sFrom, toISO: sTo }),
  ]);

  if (!companiesRes.ok) return { ok: false, error: companiesRes.error };
  const companies = companiesRes.data;

  // ── Companies rollup ──
  const attention: { name: string; issue: string }[] = [];
  let ready = 0;
  for (const c of companies) {
    if (!c.adminName) attention.push({ name: c.name, issue: "No admin yet" });
    else if (!c.stripeOnboarded)
      attention.push({ name: c.name, issue: "Stripe not finished" });
    else ready++;
  }

  // ── Revenue rollup ──
  const revenue: Overview["revenue"] = {
    available: revMonthRes.ok,
    mtdFee: 0,
    mtdCard: 0,
    mtdCash: 0,
    mtdRides: 0,
    prevFee: 0,
    spark: [],
    perCurrency: [],
    converted: false,
    perCompany: {},
  };
  if (revMonthRes.ok) {
    const { currencies, byCurrency, combined } = revMonthRes.data;
    // One basis for both ranges, or the month-over-month arrow would compare a
    // converted total with a CAD-only one.
    const useCombined = !!combined && (!revSixRes.ok || !!revSixRes.data.combined);
    const head = useCombined ? combined : byCurrency.CAD;
    revenue.mtdFee = head.totals.fee;
    revenue.mtdCard = head.totals.cardFee;
    revenue.mtdCash = head.totals.cashFee;
    revenue.mtdRides = head.totals.rides;
    if (currencies.length > 1) {
      revenue.converted = useCombined;
      revenue.perCurrency = currencies.map((c) => ({
        currency: c,
        fee: byCurrency[c].totals.fee,
      }));
    }
    // Each company's fee in its own currency.
    for (const summary of Object.values(byCurrency))
      for (const c of summary.byCompany)
        revenue.perCompany[c.companyId] = { fee: c.totalFee, rides: c.rides };

    if (revSixRes.ok) {
      const six = useCombined ? revSixRes.data.combined! : revSixRes.data.byCurrency.CAD;
      revenue.spark = six.byMonth.map((m) => ({ month: m.month, fee: m.totalFee }));
      revenue.prevFee = six.byMonth.find((m) => m.month === lastMonthKey())?.totalFee ?? 0;
    }
  }

  // ── Health rollup ──
  const detectorsFiring = healthRes.ok
    ? healthRes.data.detectors.filter((d) => d.count > 0).length
    : 0;
  let cronIssues = 0;
  const systemAvailable = healthRes.ok && !!healthRes.data.system;
  if (healthRes.ok && healthRes.data.system) {
    for (const j of healthRes.data.system.cron) {
      if (
        j.last_status === "failed" ||
        j.failures_24h > 0 ||
        stalled(j.schedule, j.last_run, j.active)
      )
        cronIssues++;
    }
  }
  const health: Overview["health"] = {
    available: systemAvailable,
    status:
      detectorsFiring > 0 || cronIssues > 0
        ? "bad"
        : systemAvailable
          ? "ok"
          : "warn",
    detectorsFiring,
    cronIssues,
  };

  // ── Portfolio table ──
  const portfolio: Overview["portfolio"] = companies.map((c) => ({
    companyId: c.id,
    name: c.name,
    currency: c.currency,
    onboardStatus: !c.adminName
      ? "needs_setup"
      : c.stripeOnboarded
        ? "fully_ready"
        : "cash_ready",
    stripeReady: c.stripeOnboarded,
    mtdFee: revenue.perCompany[c.id]?.fee ?? 0,
    mtdRides: revenue.perCompany[c.id]?.rides ?? 0,
  }));

  return {
    ok: true,
    data: {
      generatedAt: new Date().toISOString(),
      companies: { total: companies.length, ready, attention },
      revenue,
      health,
      portfolio,
    },
  };
}
