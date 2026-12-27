import "server-only";
import { formatMoney } from "@/lib/money";
import { checkIsLate, type TabOverview } from "@/lib/tab";
import { paymentProblemText } from "@/lib/feePaymentText";

// The morning email about the tab. Sent only when something is wrong, and every
// morning until it is not. null = all well, no email.

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export type CompanyEmailProblem = {
  company_id: string;
  company_name: string;
  problem: "not_sent" | "no_admin";
  kind?: keyof typeof EMAIL_KIND;
  error?: string | null;
};
const EMAIL_KIND = {
  first_charge: "first charge notice", receipt: "receipt", declined: "declined card email", limit: "limit change email",
  waiver_end: "email that cash rides will pause", payback_percent: "email about a new percent from card rides",
  payback_done: "email that card rides paid what was due",
};

export function buildTabAlert(
  spokeName: string,
  url: string,
  /** The tab, or why it could not be read. */
  tab: TabOverview | { failed: string },
  {
    paymentsFailed = null,
    invoices = [],
    emails = [],
  }: {
    /** Why the payments could not be compared with Stripe, or null. */
    paymentsFailed?: string | null;
    /** Invoices that did not go out, and why. */
    invoices?: string[];
    emails?: CompanyEmailProblem[];
  } = {},
  now = Date.now(),
): { subject: string; html: string } | null {
  const items: string[] = [];
  let subject = "";

  if ("failed" in tab) {
    subject = `The tab: could not be read on ${spokeName}`;
    items.push(`The tab on ${esc(spokeName)} could not be read this morning: ${esc(tab.failed)}`);
  } else {
    if (!tab.starts_on) return null;
    const money = (n: number | null, c: string) => (n == null ? "nothing" : formatMoney(n / 100, c));
    if (tab.problems.length > 0) {
      const names = [...new Set(tab.problems.map((p) => p.company_name))];
      subject =
        `The tab: ${tab.problems.length} problem${tab.problems.length === 1 ? "" : "s"} at ` +
        (names.length === 1 ? names[0] : `${names.length} companies`);
      for (const p of tab.problems.slice(0, 20)) {
        const what = p.statement_id ? "monthly statement" : p.paid_by === "account" ? "business account ride" : "cash ride";
        const day = p.occurred_at
          ? new Date(p.occurred_at).toLocaleDateString("en-CA", { month: "short", day: "numeric", timeZone: p.time_zone })
          : "";
        const says =
          p.problem === "no_fare"
            ? "Completed without a fare."
            : `The tab says ${money(p.tab, p.currency)}<br>The check gets ${money(p.expected, p.currency)}`;
        items.push(`<strong>${esc(p.company_name)}, ${what}${day && `, ${day}`}</strong><br>${says}`);
      }
      if (tab.problems.length > 20) items.push(`And ${tab.problems.length - 20} more.`);
    }
    // When the comparison failed, the stored problems are yesterday's: say that instead.
    const payments = paymentsFailed ? [] : (tab.payment_problems ?? []);
    if (paymentsFailed) {
      subject ||= "The tab: payments could not be compared with Stripe";
      items.push(`<strong>Payments could not be compared with Stripe.</strong><br>${esc(paymentsFailed)}`);
    }
    for (const p of payments.slice(0, 20)) {
      subject ||= `The tab: ${payments.length} payment${payments.length === 1 ? "" : "s"} to look at`;
      const t = paymentProblemText(p);
      items.push(`<strong>${esc(p.company_name ?? "Unknown company")}: ${esc(t.what)}</strong><br>${esc(t.says)}`);
    }
    if (payments.length > 20) items.push(`And ${payments.length - 20} more payments.`);
    const nameOf = (id: string) => tab.months.find((m) => m.company_id === id)?.company_name ?? "A company";
    for (const b of tab.billing.filter((x) => x.failing)) {
      subject ||= `The tab: ${nameOf(b.company_id)}’s card was declined`;
      items.push(`<strong>${esc(nameOf(b.company_id))}</strong><br>Its card was declined, and what it owes is not paid. ${
        b.failing!.day <= 7 ? `Day ${b.failing!.day} of 7.` : `${b.failing!.day} days now.`
      }${b.failing!.next_try || b.failing!.card === "new" ? "" : " It is not tried again by itself."}`);
    }
    for (const i of invoices) {
      subject ||= "The tab: an invoice did not go out";
      items.push(`<strong>An invoice did not go out.</strong><br>${esc(i)}`);
    }
    for (const e of emails.slice(0, 20)) {
      subject ||= `The tab: ${e.company_name} ${e.problem === "no_admin" ? "has nobody to email" : "did not get an email"}`;
      items.push(
        `<strong>${esc(e.company_name)}</strong><br>` +
          (e.problem === "no_admin"
            ? "No active admin with an email address, so its card is not charged automatically."
            : `Its ${EMAIL_KIND[e.kind!]} did not go out: ${esc(e.error ?? "no answer yet")}`),
      );
    }
    const ran = tab.runs[0]?.ran_at;
    if (checkIsLate(ran, now)) {
      subject ||= "The tab: the nightly check did not run";
      items.push(
        `<strong>The nightly check did not run.</strong><br>${ran ? `Last time: ${esc(ran.slice(0, 16).replace("T", " "))} UTC.` : "It has never run."}`,
      );
    }
    if (items.length === 0) return null;
  }

  return {
    subject,
    html: `
  <div style="font-family: -apple-system, Helvetica, Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #18181b; font-size: 16px; line-height: 1.5;">
    ${items.map((i) => `<div style="border: 1px solid #d4d4d8; border-radius: 8px; padding: 16px; margin: 16px 0;">${i}</div>`).join("")}
    <p><a href="${url}" style="display: inline-block; padding: 12px 18px; border-radius: 6px; background: #4338ca; color: #ffffff; font-weight: 600; text-decoration: none;">Look at it in Vellon Ops</a></p>
    <p style="color: #52525b; font-size: 14px;">You get this email every morning until it is fixed.</p>
  </div>`,
  };
}
