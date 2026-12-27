import { NextResponse, type NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { assertEmailAllowed, loadSpoke } from "@/lib/connectors/spoke";
import { runPaymentCheck, settleInvoices, tabRpc, tabStartsOn, type TabOverview } from "@/lib/tab";
import { buildTabAlert, type CompanyEmailProblem } from "@/lib/email/tabAlertEmail";
import { runDueInvoices } from "@/lib/invoices";

// Every morning (Vercel Schedules, vercel.json, 11:00 UTC; the check of rides runs at 09:30 on the
// spoke, the check of Stripe payments runs here). It runs HERE, not beside the check, so a check that never ran is
// noticed too. Prod spokes only: Resend has no test mode.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { data: projects, error } = await supabaseAdmin
    .from("projects")
    .select("slug")
    .eq("status", "active")
    .eq("environment", "prod")
    .not("credential_key", "is", null);
  if (error) return failed(error.message);

  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? request.nextUrl.host;
  const results: Record<string, string> = {};
  let broken = false;
  for (const { slug } of projects) {
    try {
      const spoke = await loadSpoke(slug);
      // Stripe against the tab, before reading it: what this finds goes in the same email.
      let payments: string | null = null;
      const invoices: string[] = [];
      let emails: CompanyEmailProblem[] = [];
      if (await tabStartsOn(spoke)) {
        await runPaymentCheck(spoke).catch((e) => {
          payments = (e as Error).message;
        });
        // What the charge job did not get to on the 1st.
        await runDueInvoices(spoke)
          .then((r) => invoices.push(...r.failed.map((f) => `${f.company}: ${f.error}`)))
          .catch((e) => invoices.push((e as Error).message));
        emails = await tabRpc<CompanyEmailProblem[]>(spoke, "company_fee_email_problems");
      }
      const tab = await tabRpc<TabOverview>(spoke, "company_fee_overview").catch((e) => ({ failed: (e as Error).message }));
      const mail = buildTabAlert(spoke.name, `https://${host}/${slug}/tab`, tab, { paymentsFailed: payments, invoices, emails });
      if (!("failed" in tab)) await settleInvoices(spoke, tab.months);
      if (!mail) {
        results[slug] = "all well";
        continue;
      }
      assertEmailAllowed(spoke, "The tab alert");
      await send(await ownerEmails(), mail);
      results[slug] = "emailed";
    } catch (e) {
      broken = true;
      results[slug] = (e as Error).message;
      console.error(`[tab-alert] ${slug}:`, e);
    }
  }
  // So every run leaves a line in the log, not only the ones with a problem.
  console.log("[tab-alert]", JSON.stringify(results));
  return NextResponse.json(results, { status: broken ? 500 : 200 });
}

function failed(message: string) {
  console.error("[tab-alert]", message);
  return NextResponse.json({ error: message }, { status: 500 });
}

async function ownerEmails(): Promise<string[]> {
  const { data, error } = await supabaseAdmin.from("platform_owners").select("user_id");
  if (error) throw new Error(error.message);
  const out: string[] = [];
  for (const o of data) {
    const { data: u } = await supabaseAdmin.auth.admin.getUserById(o.user_id);
    if (u.user?.email) out.push(u.user.email);
  }
  if (out.length === 0) throw new Error("No platform owner has an email address.");
  return out;
}

async function send(to: string[], mail: { subject: string; html: string }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "Vellon Ops <billing@vellon.ca>", to, ...mail }),
  });
  if (!res.ok) throw new Error(`Resend error: ${await res.text()}`);
}
