import { NextResponse, type NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { loadSpoke } from "@/lib/connectors/spoke";
import { runDueInvoices, type InvoiceRun } from "@/lib/invoices";

// Called by mgcj's company-fee-charge right after it charged a finished month. It takes no
// input: it sends what is due and nothing twice. tab-alert does the same every morning.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const secret = process.env.FEE_INVOICE_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { data: projects, error } = await supabaseAdmin
    .from("projects")
    .select("slug")
    .eq("status", "active")
    .eq("environment", "prod")
    .not("credential_key", "is", null);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const results: Record<string, InvoiceRun | { error: string }> = {};
  for (const { slug } of projects)
    results[slug] = await loadSpoke(slug)
      .then(runDueInvoices)
      .catch((e) => ({ error: (e as Error).message }));
  console.log("[fee-invoices]", JSON.stringify(results));
  return NextResponse.json(results);
}
