import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { spokeStripeGet, spokeSupabase, type Spoke } from "@/lib/connectors/spoke";
import { checkFeePayments, type PaymentCheckResult, type PaymentProblem } from "@/lib/feePaymentCheck";

// The tab: what each company owes Vellon on cash and business-account rides.
// It lives on the spoke (mgcj 20261226010000 to 20270104000000), written only by
// its company_fee_* functions. Every amount is a whole number of cents, and none
// is worked out here: the database does it, and this file only passes it on.

export type Parts = { fee: number; fee_tax: number; booking: number; booking_tax: number; total: number };

export type TabProblem = {
  company_id: string;
  company_name: string;
  currency: string;
  time_zone: string;
  problem: "no_fare" | "missing" | "wrong_amount" | "extra" | "credit_missing" | "credit_wrong";
  ride_id: string | null;
  statement_id: string | null;
  line_id: string | null;
  occurred_at: string | null;
  paid_by: string | null;
  account_name: string | null;
  fare: number | null;
  fee_percent: number | null;
  tax_rate: number | null;
  tab: number | null;
  expected: number | null;
  now: Parts | null;
  want: Parts | null;
};

export type TabMonth = {
  company_id: string;
  company_name: string;
  currency: string;
  month: string; // 'YYYY-MM-01'
  total: number;
  lines: number;
  closed: boolean;
  /** Payments cover the oldest month first. */
  paid: boolean;
};

export type CardLabel = { brand: string | null; last4: string | null };
export type PaymentRun = { ran_at: string; checked: number; added: number; problems: number };
/** What was due when an automatic charge was declined is still not paid (mgcj 20261231000000). */
export type TabFailing = {
  since: string;
  /** Calendar days since then, in the company's zone. */
  day: number;
  /** The last of days 0, 3, 5 and 7 that is done. */
  step: number;
  /** new: not tried yet. finished, worn: only another card helps. confirm: only Pay now works. */
  card: "new" | "retry" | "finished" | "confirm" | "worn";
  declines: number;
  declined_at: string | null;
  /** YYYY-MM-DD, the company's own day. null = no more automatic tries. */
  next_try: string | null;
};
export type TabBilling = {
  company_id: string;
  /** false = Vellon paused it. */
  charging: boolean;
  limit: number;
  card: CardLabel | null;
  charge: { state: "open" | "failed"; tried_at: string | null } | null;
  failing: TabFailing | null;
};
export type TabPayment = {
  id: string;
  /** payback: card rides, one row a month. */
  kind: "card_charge" | "payment_received" | "charge_returned" | "payback";
  at: string;
  month: string;
  /** On a payback row: how many. */
  rides: number | null;
  /** Below zero = it went back to the company. */
  amount: number;
  reason: string | null;
  by: string | null;
  source: "normal" | "automatic" | "person";
  why: "limit" | "month_end" | "pay_now" | "retry" | null;
  brand: string | null;
  last4: string | null;
  intent: string | null;
};
export type TabCompany = {
  company_id: string;
  company_name: string;
  currency: string;
  time_zone: string;
  demo: boolean;
  balance: number;
  charging: boolean;
  limit: number;
  card: (CardLabel & { exp_month: number | null; exp_year: number | null }) | null;
  charge: { id: string; state: "open" | "failed"; amount: number; held: number; error: string | null; tried_at: string | null } | null;
  failing: TabFailing | null;
  /** Card rides pay towards the tab. `taking`: also charging is not paused and the terms are accepted. */
  payback: { on: boolean; percent: number; taking: boolean };
  payments: TabPayment[];
};
export type PaybackRide = {
  ride_id: string; ride_ref: string | null; at: string; amount: number; fare: number | null;
  paid_by: string; service: string | null; account_name: string | null;
};

/** Cash rides pause without a working card (mgcj 20270101000000). null = the rule does not apply. */
export type CashStatus = {
  paused: boolean;
  why: "no_card" | "unpaid" | null;
  since: string | null;
  /** YYYY-MM-DD: the first day cash is paused if nothing changes. */
  pauses_on: string | null;
  waiver: { until: string | null; reason: string; by: string; at: string } | null;
};
export type CashRow = { company_id: string; company_name: string; currency: string; status: CashStatus | null };
export type CashEvent = {
  kind: "allowed" | "paused" | "back";
  at: string;
  until?: string | null;
  reason?: string;
  by?: string;
  ended_at?: string | null;
  ended_by?: string | null;
};
export type CashCompany = { status: CashStatus | null; history: CashEvent[] };

export type TabRun = { ran_at: string; lines_checked: number; added: number; problems: number };

export type TabOverview = {
  /** null = the tab is switched off on this spoke. */
  starts_on: string | null;
  months: TabMonth[];
  problems: TabProblem[];
  runs: TabRun[];
  /** Everything on the tab less every payment. */
  balances: { company_id: string; currency: string; balance_cents: number }[];
  billing: TabBilling[];
  /** From the last run against Stripe. null = it has never run. */
  payment_problems: PaymentProblem[] | null;
  payment_runs: PaymentRun[];
};

export type TabLine = {
  id: string;
  kind: "ride" | "statement_credit" | "correction";
  occurred_at: string;
  source: "normal" | "automatic" | "person";
  fare: number | null;
  fee_percent: number | null;
  tax_rate: number | null;
  fee: number;
  booking: number;
  tax: number;
  booking_with_tax: number;
  total: number;
  paid_by: string | null;
  service: string | null;
  no_booking_fee: boolean;
  account_name: string | null;
  reason: string | null;
  created_by: string | null;
  corrects_kind: string | null;
  corrects_at: string | null;
  corrected: boolean;
};

type InvoiceSide = { rides: number; fares: number; fee: number; booking: number; booking_rides: number; tax: number };
export type TabInvoice = {
  company_id: string;
  company_name: string;
  currency: string;
  total: number;
  cash: InvoiceSide & { percent: number };
  account: InvoiceSide;
  credit: { count: number; amount: number; tax: number };
  correction: { count: number; amount: number; tax: number };
};

/** The spoke does not have the tab yet (its migrations are not applied). */
export class TabNotInstalled extends Error {}

export async function tabRpc<T>(spoke: Spoke, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await spokeSupabase(spoke).rpc(fn, args);
  if (error) {
    if (error.code === "PGRST202")
      throw new TabNotInstalled(
        `The tab is not on "${spoke.name}" yet: apply mgcj migrations 20261226010000 to 20270104000000 there.`,
      );
    throw new Error(error.message);
  }
  return data as T;
}

/** The cash rule, or null while its migration is not on this spoke. */
export const cashRpc = <T>(spoke: Spoke, fn: string, args: Record<string, unknown> = {}): Promise<T | null> =>
  tabRpc<T>(spoke, fn, args).catch((e) => {
    if (e instanceof TabNotInstalled) return null;
    throw e;
  });

/** A nightly check later than this has not run. It runs every 24 hours. */
export const CHECK_LATE_HOURS = 26;
export const checkIsLate = (ranAt: string | undefined, now = Date.now()) =>
  !ranAt || now - new Date(ranAt).getTime() > CHECK_LATE_HOURS * 3_600_000;

/**
 * The red mark in the menu: problems in the last check, or "!" when the check is
 * late or cannot be read. null = nothing to show, including a spoke without the tab.
 */
export async function tabBadge(spoke: Spoke): Promise<string | null> {
  const db = spokeSupabase(spoke);
  const [settings, run, payments] = await Promise.all([
    db.from("company_fee_settings").select("starts_on").maybeSingle(),
    db.from("company_fee_check_runs").select("ran_at, problems").order("ran_at", { ascending: false }).limit(1).maybeSingle(),
    db.from("company_fee_payment_runs").select("problems").order("ran_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (settings.error?.code === "PGRST205") return null;
  if (settings.error || run.error || payments.error) return "!";
  if (!settings.data?.starts_on) return null;
  if (checkIsLate(run.data?.ran_at)) return "!";
  const n = (run.data?.problems as unknown[]).length + ((payments.data?.problems as unknown[] | undefined)?.length ?? 0);
  return n > 0 ? String(n) : null;
}

/** Compares the tab with Vellon's own Stripe account and stores the result. Throws when Stripe cannot be read. */
export const runPaymentCheck = (spoke: Spoke): Promise<PaymentCheckResult> =>
  checkFeePayments({ stripe: (path) => spokeStripeGet(spoke, path), rpc: (fn, args) => tabRpc(spoke, fn, args) });

/**
 * A sent invoice becomes paid when the tab's payments cover its month. Nobody marks one
 * paid by hand: the payment is recorded once, on the tab. Prod only, like every hub write.
 */
export async function settleInvoices(spoke: Spoke, months: TabMonth[]): Promise<void> {
  if (spoke.environment !== "prod") return;
  for (const m of months) {
    if (!m.paid || !m.closed) continue;
    const { error } = await supabaseAdmin
      .from("invoices")
      .update({ status: "paid", paid_at: new Date().toISOString() })
      .eq("project_slug", spoke.slug)
      .eq("company_id", m.company_id)
      .eq("period_month", m.month)
      .eq("status", "sent");
    if (error) throw new Error(error.message);
  }
}

/** The tab's first month here, or null: before it, invoices are still marked paid by hand. */
export async function tabStartsOn(spoke: Spoke): Promise<string | null> {
  const { data } = await spokeSupabase(spoke).from("company_fee_settings").select("starts_on").maybeSingle();
  return data?.starts_on ?? null;
}

/** Invoice status per `company|month`, from the hub. */
export async function invoiceStates(spoke: Spoke): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from("invoices")
      .select("company_id, period_month, status")
      .eq("project_slug", spoke.slug)
      .order("id")
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const i of data) out[`${i.company_id}|${i.period_month}`] = i.status;
    if (data.length < 1000) return out;
  }
}

/**
 * A month is closed when its invoice goes out: after that no line can enter it.
 * Refuses unless the invoice says exactly what the tab says and the company's
 * whole tab matches its rides. Safe to call again.
 */
export async function closeTabMonth(
  spoke: Spoke,
  invoice: { company_id: string; period_month: string; due: number },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const dueCents = Math.round(invoice.due * 100);
  const tabTotal = async (): Promise<number | null> => {
    const rows = await tabRpc<TabInvoice[] | null>(spoke, "company_fee_invoice", { p_month: invoice.period_month });
    return rows ? (rows.find((r) => r.company_id === invoice.company_id)?.total ?? 0) : null;
  };
  const stale = {
    ok: false as const,
    error: "The tab has changed since this draft was made. Generate the drafts again, then send.",
  };
  try {
    const before = await tabTotal();
    if (before === null) return { ok: true }; // a month before the tab started
    if (before !== dueCents) return stale;
    await tabRpc(spoke, "company_fee_close_month", { p_company: invoice.company_id, p_month: invoice.period_month });
    // A line that got in between the two reads is in the closed month for good:
    // the draft has to be made again.
    return (await tabTotal()) === dueCents ? { ok: true } : stale;
  } catch (e) {
    if (e instanceof TabNotInstalled) return { ok: true };
    return { ok: false, error: `${(e as Error).message}. See "The tab" for this company.` };
  }
}
