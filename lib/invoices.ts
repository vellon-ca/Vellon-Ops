import "server-only";
import { assertEmailAllowed, assertHubWritable, spokeSupabase, type Spoke } from "@/lib/connectors/spoke";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { readPlatformSettings } from "@/lib/platformSettings";
import { buildInvoicePdf, type InvoiceAccountSection, type InvoiceTaxLine } from "@/lib/pdf/invoice";
import { buildInvoiceEmailHtml, buildTabInvoiceEmail } from "@/lib/email/invoiceEmail";
import { documentMoney } from "@/lib/money";
import { closeTabMonth, tabRpc, tabStartsOn, TabNotInstalled, type TabCompany, type TabInvoice } from "@/lib/tab";
import {
  fetchFeeBreakdown, fetchFeeReturns, fetchRevRows, isMissingSchema, monthBounds, round2, rowCurrency,
  type FeeBreakdownRow, type FeeReturn, type RevRow,
} from "@/lib/reportRows";

// One company's monthly invoice: working it out, drawing it, sending it. The Revenue screen
// (a person) and runDueInvoices (nobody) use the same code. NOTHING HERE CHECKS WHO IS
// ASKING: never re-export from a "use server" file.

const RESEND_FROM_ADDRESS = "Vellon <billing@vellon.ca>";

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

// One company's document for a month, as the hub's `invoices` row carries it.
export type ComputedInvoice = InvoicePdfRow & { project_slug: string };

// The month's documents, computed from live spoke data. Writes nothing. Shared
// by generateInvoices (which saves the rows) and previewInvoices (which never
// does), so a preview shows what the real button would produce.
//
// `allowMissingHstNumber` is for the preview alone: platform_settings is one
// row shared with production, so a dev spoke with the tax switch on cannot be
// made to pass the refusal below by typing a number in.
export async function computeInvoiceRows(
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
  const settingsRes = await readPlatformSettings();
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
export async function closeInvoiceMonth(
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

export type BuiltInvoicePdf = {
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
  /** What payments cover of it. NULL = a month before the tab. */
  settled: InvoiceSettled | null;
  paymentRows: PaymentRow[];
};

/** In dollars, below zero: it comes off. */
export type PaymentRow = { label: string; amount: number };

/** Cents. `payments` can be empty while something is paid: after a refund only the total is sure. */
export type InvoiceSettled = {
  total: number;
  left: number;
  /** payback: every card ride that paid some of it, as one. */
  payments: { kind: "card_charge" | "payment_received" | "payback"; at: string; amount: number; brand: string | null; last4: string | null; rides?: number | null }[];
};

// Shared by sendInvoice and previewInvoicePdf: builds the PDF from current
// invoice/company/platform-settings data, uploads it (upsert — regenerating
// is always safe, drafts can still change up until sent/paid locks them), and
// stamps pdf_path. Deliberately doesn't require a billing_email — Preview and
// the manual-delivery path both need to work for companies that don't have
// one yet.
export async function buildAndStoreInvoicePdf(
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
export type InvoicePdfRow = Pick<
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
export async function renderInvoicePdf(
  spoke: Spoke,
  invoice: InvoicePdfRow,
  preview?: string,
): Promise<
  { ok: true; data: Omit<BuiltInvoicePdf, "pdfPath"> } | { ok: false; error: string }
> {
  const mgcj = spokeSupabase(spoke);
  const { data: company, error: companyErr } = await mgcj
    .from("companies")
    .select("billing_email, billing_address, timezone")
    .eq("id", invoice.company_id)
    .maybeSingle();
  if (companyErr) return { ok: false, error: companyErr.message };

  const settingsRes = await readPlatformSettings();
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

  const startsOn = await tabStartsOn(spoke);
  let settled: InvoiceSettled | null = null;
  let zone = "UTC";
  if (startsOn && invoice.period_month >= startsOn) {
    try {
      settled = await tabRpc<InvoiceSettled>(spoke, "company_fee_month_paid", {
        p_company: invoice.company_id, p_month: invoice.period_month,
      });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    zone = company?.timezone ?? zone;
  }
  const payments = settled ? paymentRows(settled, zone) : null;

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
    payments: settled && payments ? { rows: payments, left: settled.left / 100 } : null,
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
      settled,
      paymentRows: payments ?? [],
    },
  };
}


const BRANDS: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover" };

function paymentRows(s: InvoiceSettled, timeZone: string): PaymentRow[] {
  const day = (at: string) => new Date(at).toLocaleDateString("en-CA", { month: "short", day: "numeric", timeZone });
  const rows = s.payments.map((p) => ({
    label: p.kind === "payback" ? `From ${p.rides} card ride${p.rides === 1 ? "" : "s"}`
      : `${p.kind === "card_charge" ? `${BRANDS[p.brand ?? ""] ?? "Card"} ending ${p.last4 ?? "????"}` : "Payment received"}, ${day(p.at)}`,
    amount: -p.amount / 100,
  }));
  const paid = s.total - s.left;
  if (rows.length === 0 && s.total > 0 && paid > 0) rows.push({ label: "Already paid", amount: -paid / 100 });
  return rows;
}

/** Sends one invoice and locks it. The caller has checked who is asking. */
export async function deliverInvoice(
  spoke: Spoke,
  id: string,
): Promise<{ ok: true; to: string[]; pdfPath: string } | { ok: false; error: string }> {
  // RESEND_API_KEY is the LIVE key in every environment and Resend has no test mode: these
  // two are all that stands between a dev spoke and a real company's inbox. They throw.
  assertEmailAllowed(spoke, "Sending an invoice");
  assertHubWritable(spoke, "Sending an invoice");

  const { data: head, error: headErr } = await supabaseAdmin
    .from("invoices")
    .select("currency, company_id, period_month, status")
    .eq("id", id)
    .eq("project_slug", spoke.slug)
    .maybeSingle();
  if (headErr) return { ok: false, error: headErr.message };
  if (!head) return { ok: false, error: "Invoice not found." };

  const startsOn = await tabStartsOn(spoke);
  const onTab = !!startsOn && head.period_month >= startsOn;
  let hasCard = false;
  let admins: string[] = [];
  if (onTab) {
    try {
      const co = await tabRpc<TabCompany | null>(spoke, "company_fee_company", { p_company: head.company_id });
      hasCard = !!co?.card;
      admins = await tabRpc<string[]>(spoke, "company_fee_admin_emails", { p_company: head.company_id });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
  // Vellon's payment instructions are an Interac e-transfer, which only works in Canada.
  if (head.currency !== "CAD" && !hasCard)
    return {
      ok: false,
      error: `This invoice is in ${head.currency} and the company has no card saved, so it has no way to pay it. You can still preview it.`,
    };

  const { data: company, error: coErr } = await spokeSupabase(spoke)
    .from("companies").select("billing_email").eq("id", head.company_id).maybeSingle();
  if (coErr) return { ok: false, error: coErr.message };
  const to = company?.billing_email ? [company.billing_email as string] : admins;
  if (to.length === 0)
    return {
      ok: false,
      error:
        "Add a billing email for this company first (Companies → Edit) — or use Preview / Download PDF to send it manually.",
    };

  // After this the month can take no more lines. If the email then fails, sending again is
  // safe; nothing can have changed.
  const closed = await closeInvoiceMonth(spoke, id);
  if (!closed.ok) return closed;
  const built = await buildAndStoreInvoicePdf(spoke, id);
  if (!built.ok) return built;
  const b = built.data;

  // Taken before it is sent: the charge job and the morning run can arrive together.
  if (head.status === "draft") {
    const { data: mine, error } = await supabaseAdmin
      .from("invoices")
      .update({ status: "sent", sent_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "draft")
      .select("id");
    if (error) return { ok: false, error: error.message };
    if (!mine?.length) return { ok: false, error: "This invoice is already being sent." };
  }
  const mail = b.settled
    ? buildTabInvoiceEmail({
        currency: b.currency, periodLabel: b.periodLabel, total: b.totalDue, left: b.settled.left / 100,
        payments: b.paymentRows, hasCard, paymentInstructions: b.paymentInstructions,
      })
    : {
        // The headline figure is what they owe (fee + tax), matching the PDF's "Amount due".
        subject: `Your Vellon platform fee invoice for ${b.periodLabel} — ${documentMoney(b.currency)(b.totalDue)} due`,
        html: buildInvoiceEmailHtml(b),
      };
  let problem: string | null = null;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM_ADDRESS,
        to,
        ...mail,
        attachments: [
          { filename: `${b.invoiceNumber}.pdf`, content: Buffer.from(b.pdfBytes).toString("base64"), content_type: "application/pdf" },
        ],
      }),
    });
    if (!res.ok) problem = `Resend error: ${await res.text()}`;
  } catch (e) {
    problem = `Resend could not be reached: ${(e as Error).message}`;
  }
  if (problem) {
    if (head.status === "draft")
      await supabaseAdmin.from("invoices").update({ status: "draft", sent_at: null }).eq("id", id).eq("status", "sent");
    return { ok: false, error: problem };
  }

  const patch =
    b.settled && b.settled.left === 0
      ? { status: "paid", sent_at: new Date().toISOString(), paid_at: new Date().toISOString() }
      : { status: "sent", sent_at: new Date().toISOString() };
  const { error: updateErr } = await supabaseAdmin.from("invoices").update(patch).eq("id", id);
  if (updateErr) return { ok: false, error: updateErr.message };
  if (onTab)
    await tabRpc(spoke, "company_fee_invoice_sent", { p_company: head.company_id, p_month: head.period_month }).catch((e) =>
      console.error("[invoices] sent, but the tab was not told:", e),
    );
  return { ok: true, to, pdfPath: b.pdfPath };
}

type Ready = { company_id: string; month: string; why: string | null; has_card: boolean };
export type InvoiceRun = { sent: string[]; failed: { company: string; error: string }[] };

/**
 * Every invoice that may go now, for the month that just ended. The spoke says which
 * (company_fee_invoices_ready): the month is over, the tab matches the rides, and the card
 * charge has its answer. Running it again sends nothing twice.
 */
export async function runDueInvoices(spoke: Spoke): Promise<InvoiceRun> {
  const out: InvoiceRun = { sent: [], failed: [] };
  if (!(await tabStartsOn(spoke))) return out;
  const ready = (await tabRpc<Ready[]>(spoke, "company_fee_invoices_ready")).filter((r) => r.why === null);
  // Not every company's month ends in the same hour.
  for (const month of [...new Set(ready.map((r) => r.month))]) {
    const due = new Map(ready.filter((r) => r.month === month).map((r) => [r.company_id, r]));
    const { data: have, error } = await supabaseAdmin
      .from("invoices").select("company_id, status").eq("project_slug", spoke.slug).eq("period_month", month);
    if (error) throw new Error(error.message);
    const done = new Set((have ?? []).filter((i) => i.status !== "draft").map((i) => i.company_id));
    if ([...due.keys()].every((id) => done.has(id))) continue;

    const computed = await computeInvoiceRows(spoke, month.slice(0, 7));
    if (!computed.ok) throw new Error(computed.error);
    // Outside Canada and no card: no way to pay it. It stays unsent, and Send says why.
    const rows = computed.rows.filter(
      (r) => due.has(r.company_id) && !done.has(r.company_id) && (r.currency === "CAD" || due.get(r.company_id)!.has_card),
    );
    if (rows.length === 0) continue;
    assertHubWritable(spoke, "Generating invoices");
    const { data: saved, error: saveErr } = await supabaseAdmin
      .from("invoices")
      .upsert(
        rows.map((r) => ({ ...r, status: "draft", generated_at: new Date().toISOString() })),
        { onConflict: "project_slug,company_id,period_month" },
      )
      .select("id, company_name");
    if (saveErr) throw new Error(saveErr.message);
    for (const i of saved ?? []) {
      const res = await deliverInvoice(spoke, i.id).catch((e) => ({ ok: false as const, error: (e as Error).message }));
      if (res.ok) out.sent.push(i.company_name);
      else out.failed.push({ company: i.company_name, error: res.error });
    }
  }
  return out;
}
