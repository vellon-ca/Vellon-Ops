"use server";

import { requirePlatformOwner } from "@/lib/auth/guard";
import { loadSpoke } from "@/lib/connectors/spoke";
import { writeAudit } from "@/lib/audit";
import { invoiceStates, tabRpc, type Parts, type TabLine, type TabOverview } from "@/lib/tab";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export type TabLines = { time_zone: string; total: number; lines: TabLine[] };
export type TabData = TabOverview & { invoices: Record<string, string> };
export type CorrectionPreview = { line_id: string | null; now: Parts; change: Parts; after: Parts };

const fail = (e: unknown) => ({ ok: false as const, error: (e as Error).message });

export async function getTab(slug: string): Promise<Result<TabData>> {
  await requirePlatformOwner();
  try {
    const spoke = await loadSpoke(slug);
    const [overview, invoices] = await Promise.all([
      tabRpc<TabOverview>(spoke, "company_fee_overview"),
      invoiceStates(spoke),
    ]);
    return { ok: true, data: { ...overview, invoices } };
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
    return { ok: true, data: null };
  } catch (e) {
    return fail(e);
  }
}
