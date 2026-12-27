"use server";

import { requirePlatformOwner } from "@/lib/auth/guard";
import { loadSpoke, spokeFunction } from "@/lib/connectors/spoke";
import { writeAudit } from "@/lib/audit";
import { cashRpc, invoiceStates, runPaymentCheck, settleInvoices, tabRpc, type CashCompany, type CashRow, type PaybackRide, type Parts, type TabCompany, type TabLine, type TabOverview } from "@/lib/tab";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export type TabLines = { time_zone: string; total: number; lines: TabLine[] };
/** `cash`: null while the cash rule is not installed there. */
export type TabData = TabOverview & { invoices: Record<string, string>; cash: CashRow[] | null };
export type CorrectionPreview = { line_id: string | null; now: Parts; change: Parts; after: Parts };

const fail = (e: unknown) => ({ ok: false as const, error: (e as Error).message });

export async function getTab(slug: string): Promise<Result<TabData>> {
  await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    const [overview, invoices, cash] = await Promise.all([
      tabRpc<TabOverview>(spoke, "company_fee_overview"),
      invoiceStates(spoke),
      cashRpc<CashRow[]>(spoke, "company_cash_list"),
    ]);
    return { ok: true, data: { ...overview, invoices, cash } };
  } catch (e) {
    return fail(e);
  }
}

export async function getTabLines(
  slug: string,
  input: { companyId: string; month: string },
): Promise<Result<TabLines>> {
  await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    const data = await tabRpc<TabLines>(spoke, "company_fee_month_lines", {
      p_company: input.companyId,
      p_month: input.month,
    });
    return { ok: true, data };
  } catch (e) {
    return fail(e);
  }
}

type CorrectionInput = { lineId: string; fee: number; booking: number };
const wholeCents = (...n: number[]) => n.every((x) => Number.isSafeInteger(x));

export async function previewCorrection(slug: string, input: CorrectionInput): Promise<Result<CorrectionPreview>> {
  await requirePlatformOwner();
  if (!wholeCents(input.fee, input.booking)) return { ok: false, error: "Enter both amounts." };
  try {
    const spoke = await loadSpoke(slug);
    const data = await tabRpc<CorrectionPreview>(spoke, "company_fee_correct_to", {
      p_line: input.lineId, p_fee: input.fee, p_booking: input.booking,
      p_seen: null, p_reason: null, p_by: null, p_save: false,
    });
    return { ok: true, data };
  } catch (e) {
    return fail(e);
  }
}

/** `seen` is the line's total when the window opened; the database refuses a stale one. */
export async function saveCorrection(
  slug: string,
  input: CorrectionInput & { seen: number; reason: string },
): Promise<Result<CorrectionPreview>> {
  const owner = await requirePlatformOwner();
  if (!wholeCents(input.fee, input.booking, input.seen)) return { ok: false, error: "Enter both amounts." };
  if (!input.reason.trim()) return { ok: false, error: "Write a reason." };
  try {
    const spoke = await loadSpoke(slug);
    const data = await tabRpc<CorrectionPreview>(spoke, "company_fee_correct_to", {
      p_line: input.lineId, p_fee: input.fee, p_booking: input.booking,
      p_seen: input.seen, p_reason: input.reason, p_by: owner.email ?? owner.id, p_save: true,
    });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.correct", target: input.lineId,
      before: data.now, after: { ...data.after, reason: input.reason.trim(), correction: data.line_id },
    });
    return { ok: true, data };
  } catch (e) {
    return fail(e);
  }
}

/** Sends no amounts to write: the database sets the line to its own second calculation. */
export async function fixProblem(
  slug: string,
  input: { lineId: string; seen: number; expected: number; reason: string },
): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  if (!wholeCents(input.seen, input.expected)) return { ok: false, error: "Nothing to fix." };
  if (!input.reason.trim()) return { ok: false, error: "Write a reason." };
  try {
    const spoke = await loadSpoke(slug);
    const id = await tabRpc<string>(spoke, "company_fee_fix", {
      p_line: input.lineId, p_seen: input.seen, p_expected: input.expected,
      p_reason: input.reason, p_by: owner.email ?? owner.id,
    });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.fix", target: input.lineId,
      before: { total: input.seen }, after: { total: input.expected, reason: input.reason.trim(), correction: id },
    });
    // So the menu's red number drops now, not tomorrow. The fix is already saved.
    await tabRpc(spoke, "company_fee_run_check", { p_from: null }).catch((e) =>
      console.error("[tab] check after a fix failed:", e),
    );
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

export async function runTabCheck(slug: string): Promise<Result<null>> {
  await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    await tabRpc(spoke, "company_fee_run_check", { p_from: null });
    await runPaymentCheck(spoke);
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

export async function getTabCompany(slug: string, companyId: string): Promise<Result<TabCompany>> {
  await requirePlatformOwner();
  try {
    const data = await tabRpc<TabCompany | null>(await loadSpoke(slug), "company_fee_company", { p_company: companyId });
    return data ? { ok: true, data } : { ok: false, error: "No such company." };
  } catch (e) {
    return fail(e);
  }
}

export async function getTabCash(slug: string, companyId: string): Promise<Result<CashCompany | null>> {
  await requirePlatformOwner();
  try {
    return { ok: true, data: await cashRpc<CashCompany>(await loadSpoke(slug), "company_cash_company", { p_company: companyId }) };
  } catch (e) {
    return fail(e);
  }
}

/** Cash rides although the card is missing or a payment is overdue. Replaces an earlier one. */
export async function allowCash(
  slug: string,
  input: { companyId: string; until: string | null; reason: string },
): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  if (!input.reason.trim()) return { ok: false, error: "Write a reason." };
  try {
    const spoke = await loadSpoke(slug);
    await tabRpc(spoke, "company_cash_allow", {
      p_company: input.companyId, p_until: input.until, p_reason: input.reason, p_by: owner.email ?? owner.id,
    });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.cash_allow", target: input.companyId,
      after: { until: input.until, reason: input.reason.trim() },
    });
    // A short one warns the company now. If this fails the hourly job sends it.
    await spokeFunction(spoke, "company-fee-charge", { action: "emails", company: input.companyId }).catch((e) =>
      console.error("[tab] waiver email left for the hourly job:", e),
    );
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

export async function endCash(slug: string, input: { companyId: string }): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    const ended = await tabRpc<boolean>(spoke, "company_cash_allow_end", { p_company: input.companyId, p_by: owner.email ?? owner.id });
    if (ended)
      await writeAudit({ actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.cash_end", target: input.companyId });
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

/** Pay now stops too while a company is paused. */
export async function setCharging(slug: string, input: { companyId: string; on: boolean }): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    await tabRpc(spoke, "company_fee_set_charging", { p_company: input.companyId, p_on: input.on });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.charging", target: input.companyId,
      after: { charging: input.on },
    });
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

const RETRY_REFUSED: Record<string, string> = {
  amount_changed: "What they owe has changed. Close this and look at the new amount.",
  busy: "A payment is already in progress. Look again in a few minutes.",
  not_due: "Nothing is overdue any more.",
  nothing_owed: "Nothing is owed any more.",
  card_finished: "This card cannot be used any more. They have to add another one.",
  card_worn: "This card was declined too many times. They have to add another one.",
  card_confirm: "Their bank wants them to confirm it. Only Pay now in their dashboard works.",
  no_card: "They have no card.",
  off: "Charging is paused for this company.",
};

/** Charges what the window showed, never more. A click by Vellon does not move the 7 days. */
export async function tryCardAgain(slug: string, input: { companyId: string; amount: number }): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  if (!wholeCents(input.amount)) return { ok: false, error: "Nothing to charge." };
  try {
    const spoke = await loadSpoke(slug);
    const unknown = "Stripe’s answer is not known yet. Look again in a few minutes before anything else.";
    let r: { state?: string; reason?: string; code?: string; amount?: number } | null = null;
    try {
      r = await spokeFunction(spoke, "company-fee-charge", { action: "retry", company: input.companyId, amount: input.amount }, 50_000);
    } finally {
      // Also when no answer came back: the card may have been charged.
      await writeAudit({
        actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.retry", target: input.companyId,
        after: { asked: input.amount, state: r?.state ?? "no answer", code: r?.code ?? r?.reason ?? null, charged: r?.state === "paid" ? r.amount : 0 },
      });
    }
    if (r?.state === "paid") {
      await tabRpc<TabOverview>(spoke, "company_fee_overview")
        .then((o) => settleInvoices(spoke, o.months))
        .catch((e) => console.error("[tab] invoices not settled:", e));
      return { ok: true, data: null };
    }
    if (r?.state === "declined") return { ok: false, error: `Declined again (${r.code ?? "no reason given"}). Nothing was charged.` };
    if (r?.state === "cancelled") return { ok: false, error: "Nothing was charged. Try once more." };
    if (r?.state === "refused") return { ok: false, error: RETRY_REFUSED[r.reason ?? ""] ?? "It could not be charged." };
    return { ok: false, error: unknown };
  } catch (e) {
    return fail(e);
  }
}

/** Applies at once. */
export async function setLimit(
  slug: string,
  input: { companyId: string; from: number; limit: number },
): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  if (!wholeCents(input.limit)) return { ok: false, error: "Enter an amount." };
  try {
    const spoke = await loadSpoke(slug);
    await tabRpc(spoke, "company_fee_set_limit", { p_company: input.companyId, p_limit: input.limit });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.limit", target: input.companyId,
      before: { limit: input.from }, after: { limit: input.limit },
    });
    // The company is told now. If this fails the hourly job sends it, before any charge.
    await spokeFunction(spoke, "company-fee-charge", { action: "emails", company: input.companyId }).catch((e) =>
      console.error("[tab] limit email left for the hourly job:", e),
    );
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

/** Applies at once, to the next fare. */
export async function setPayback(
  slug: string,
  input: { companyId: string; from: { on: boolean; percent: number }; on: boolean; percent: number },
): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  if (!Number.isInteger(input.percent) || input.percent < 1 || input.percent > 50)
    return { ok: false, error: "Enter a whole number from 1 to 50." };
  try {
    const spoke = await loadSpoke(slug);
    await tabRpc(spoke, "company_fee_set_payback", { p_company: input.companyId, p_on: input.on, p_percent: input.percent });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.payback", target: input.companyId,
      before: input.from, after: { on: input.on, percent: input.percent },
    });
    // A new percent is told by email now. If this fails the hourly job sends it.
    await spokeFunction(spoke, "company-fee-charge", { action: "emails", company: input.companyId }).catch((e) =>
      console.error("[tab] payback email left for the hourly job:", e),
    );
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

export async function getPaybackRides(slug: string, input: { companyId: string; month: string }): Promise<Result<PaybackRide[]>> {
  await requirePlatformOwner();
  try {
    const data = await tabRpc<PaybackRide[]>(await loadSpoke(slug), "company_fee_payback_rides", { p_company: input.companyId, p_month: input.month });
    return { ok: true, data };
  } catch (e) {
    return fail(e);
  }
}

/** Money that came outside the card. `key` is made when the window opens: a second click adds nothing. */
export async function recordPayment(
  slug: string,
  input: { companyId: string; amount: number; date: string; reason: string; key: string },
): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  if (!wholeCents(input.amount)) return { ok: false, error: "Enter an amount." };
  if (!input.reason.trim()) return { ok: false, error: "Write a reason." };
  try {
    const spoke = await loadSpoke(slug);
    const id = await tabRpc<string>(spoke, "company_fee_record_payment", {
      p_company: input.companyId, p_amount: input.amount, p_paid_on: input.date,
      p_reason: input.reason, p_by: owner.email ?? owner.id, p_key: input.key,
    });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.payment", target: input.companyId,
      after: { amount: input.amount, date: input.date, reason: input.reason.trim(), line: id },
    });
    // The payment is saved; an invoice left at "sent" is put right by the morning run.
    await tabRpc<TabOverview>(spoke, "company_fee_overview")
      .then((o) => settleInvoices(spoke, o.months))
      .catch((e) => console.error("[tab] invoices not settled:", e));
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}

/** A refund or a lost dispute the check found. The company owes that money again. */
export async function recordReturn(
  slug: string,
  input: { companyId: string; chargeId: string; ref: string; amount: number; reason: string },
): Promise<Result<null>> {
  const owner = await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    const id = await tabRpc<string>(spoke, "company_fee_record_return", {
      p_charge: input.chargeId, p_amount: input.amount, p_ref: input.ref, p_reason: input.reason, p_by: owner.email ?? owner.id,
    });
    await writeAudit({
      actorUserId: owner.id, projectSlug: spoke.slug, action: "tab.return", target: input.companyId,
      after: { amount: input.amount, ref: input.ref, line: id },
    });
    await runPaymentCheck(spoke).catch((e) => console.error("[tab] check after a return failed:", e));
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}
