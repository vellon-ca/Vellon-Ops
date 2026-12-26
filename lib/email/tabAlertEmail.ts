import "server-only";
import { formatMoney } from "@/lib/money";
import { checkIsLate, type TabOverview } from "@/lib/tab";

// The morning email about the tab. Sent only when something is wrong, and every
// morning until it is not. null = all well, no email.

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function buildTabAlert(
  spokeName: string,
  url: string,
  /** The tab, or why it could not be read. */
  tab: TabOverview | { failed: string },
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
    <p>No amount on the tab was changed.</p>
    <p><a href="${url}" style="display: inline-block; padding: 12px 18px; border-radius: 6px; background: #4338ca; color: #ffffff; font-weight: 600; text-decoration: none;">Look at it in Vellon Ops</a></p>
    <p style="color: #52525b; font-size: 14px;">You get this email every morning until it is fixed.</p>
  </div>`,
  };
}
