// Stripe against the tab ("check 2"; mgcj-app .claude/notes/company-fee-collection-design.md §8).
// Every payment companies made to Vellon must be on the tab, and every card payment on the
// tab must be at Stripe, for the same amount, currency and company. Refunds and lost
// disputes too.
//
// It puts right one thing by itself: a payment Stripe has and the tab does not, when the
// charge it belongs to is known. Everything else is for a person. It never moves money.
//
// No imports: Stripe and the database are handed in, so
// mgcj-app/.claude/notes/company-fee-payment-check-test.mjs can run it on dev.

export type PaymentProblem = {
  problem:
    | "unknown_payment"      // Stripe took money that no charge on the tab explains
    | "not_recorded"         // the tab refused to record a payment it should have
    | "no_payment"           // the tab says paid, Stripe says no
    | "amount_differs" | "currency_differs" | "company_differs"
    | "refund_not_on_tab" | "dispute_lost_not_on_tab"
    | "dispute_open"         // answer it at Stripe; nothing on the tab changes yet
    | "return_not_at_stripe"; // the tab says money went back, Stripe says no
  company_id: string | null;
  company_name: string | null;
  charge_id: string | null;
  intent: string;
  /** The refund or dispute, for the button that records it. */
  ref: string | null;
  currency: string | null;
  /** Cents. */
  stripe: number | null;
  tab: number | null;
  at: string;
};
export type PaymentCheckResult = { checked: number; added: { intent: string; company_id: string; amount: number }[]; problems: PaymentProblem[] };

type Fact = {
  charge_id: string; company_id: string; company_name: string; currency: string; state: string;
  intent: string; at: string; paid: number | null; returns: { ref: string; amount: number }[];
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
export type CheckDeps = {
  /** GET on Vellon's own Stripe account. */
  stripe: (path: string) => Promise<Json>;
  rpc: (fn: string, args: Record<string, unknown>) => Promise<Json>;
  now?: number;
  /** Too fresh to judge: the webhook may still be on its way. */
  minAgeMs?: number;
};

/** A dispute can arrive about four months after the payment. */
const LOOK_BACK_DAYS = 180;

export async function checkFeePayments({ stripe, rpc, now = Date.now(), minAgeMs = 3_600_000 }: CheckDeps): Promise<PaymentCheckResult> {
  const since = now - LOOK_BACK_DAYS * 86_400_000;
  const get = async (path: string): Promise<Json> => {
    const r = await stripe(path);
    // Never "no payments": a check that could not read Stripe has not checked anything.
    if (r?.error) throw new Error(`Stripe: ${r.error.message ?? r.error.code ?? "unknown error"}`);
    return r;
  };
  const list = async (path: string): Promise<Json[]> => {
    const out: Json[] = [];
    for (let after = ""; ; ) {
      const page = await get(`${path}&limit=100${after && `&starting_after=${after}`}`);
      out.push(...page.data);
      if (!page.has_more || page.data.length === 0) return out;
      after = page.data[page.data.length - 1].id;
    }
  };

  const facts = (await rpc("company_fee_payment_facts", { p_since: new Date(since).toISOString() })) as Fact[];
  const byIntent = new Map(facts.map((f) => [f.intent, f]));
  const payments = new Map<string, Json>();
  for (const pi of await list(`/payment_intents?created[gte]=${Math.floor(since / 1000)}&expand[]=data.latest_charge`))
    if (pi.metadata?.purpose === "vellon_fees") payments.set(pi.id, pi);
  // A charge on the tab that the list did not bring: an old one, or one without our label.
  for (const f of facts)
    if (!payments.has(f.intent)) {
      const pi = await stripe(`/payment_intents/${f.intent}?expand[]=latest_charge`);
      if (pi.error && pi.error.code !== "resource_missing") throw new Error(`Stripe: ${pi.error.message}`);
      payments.set(f.intent, pi.error ? { id: f.intent, status: "missing", metadata: {} } : pi);
    }

  const added: PaymentCheckResult["added"] = [];
  const problems: PaymentProblem[] = [];
  let checked = 0;

  for (const pi of payments.values()) {
    const f = byIntent.get(pi.id);
    const ch = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge : null;
    const paidAt = ((ch?.created ?? pi.created) as number | undefined) ?? null;
    const at = paidAt ? new Date(paidAt * 1000).toISOString() : (f?.at ?? new Date(now).toISOString());
    const add = (problem: PaymentProblem["problem"], more: Partial<PaymentProblem> = {}) =>
      problems.push({
        problem, company_id: f?.company_id ?? pi.metadata?.company_id ?? null, company_name: f?.company_name ?? null,
        charge_id: f?.charge_id ?? null, intent: pi.id, ref: null,
        currency: f?.currency ?? pi.currency?.toUpperCase() ?? null, stripe: pi.amount_received ?? null, tab: f?.paid ?? null, at, ...more,
      });
    if (now - new Date(at).getTime() < minAgeMs) continue;

    if (pi.status !== "succeeded") {
      if (f?.paid != null) { checked++; add("no_payment", { stripe: 0 }); }
      continue;
    }
    checked++;
    if (!f) { add("unknown_payment"); continue; }

    if (f.paid == null) {
      const card = ch?.payment_method_details?.card;
      const done = await rpc("company_fee_charge_result", {
        p_intent: pi.id, p_outcome: "paid", p_amount: pi.amount_received, p_paid_at: at,
        p_payment_method: ch?.payment_method ?? null, p_brand: card?.brand ?? null, p_last4: card?.last4 ?? null, p_source: "automatic",
      }).catch(() => null);
      if (done === null) { add("not_recorded"); continue; }
      // false: the webhook wrote it a moment ago.
      if (done) added.push({ intent: pi.id, company_id: f.company_id, amount: pi.amount_received });
    } else if (f.paid !== pi.amount_received) add("amount_differs");
    if (pi.currency?.toUpperCase() !== f.currency) add("currency_differs");
    if (pi.metadata?.company_id !== f.company_id) add("company_differs");

    // Money that went back. Each refund and each lost dispute is its own line on the tab.
    const back = new Map<string, { amount: number; kind: "refund" | "dispute"; at: string }>();
    if (ch && (ch.amount_refunded > 0 || f.returns.length > 0))
      for (const r of await list(`/refunds?payment_intent=${pi.id}`))
        if (r.status === "succeeded" || r.status === "pending")
          back.set(r.id, { amount: r.amount, kind: "refund", at: new Date(r.created * 1000).toISOString() });
    if (ch && (ch.disputed || f.returns.length > 0))
      for (const d of await list(`/disputes?payment_intent=${pi.id}`)) {
        const when = new Date(d.created * 1000).toISOString();
        if (d.status === "lost") back.set(d.id, { amount: d.amount, kind: "dispute", at: when });
        else if (d.status !== "won" && d.status !== "warning_closed" && d.status !== "prevented")
          add("dispute_open", { ref: d.id, stripe: d.amount, tab: null, at: when });
      }
    const onTab = new Map(f.returns.map((r) => [r.ref.replace(/^stripe:/, ""), Number(r.amount)]));
    for (const [ref, b] of back) {
      const t = onTab.get(ref);
      if (t !== b.amount)
        add(t == null ? (b.kind === "refund" ? "refund_not_on_tab" : "dispute_lost_not_on_tab") : "amount_differs",
            { ref, stripe: b.amount, tab: t ?? null, at: b.at });
    }
    for (const [ref, amount] of onTab)
      if (!back.has(ref)) add("return_not_at_stripe", { ref, stripe: null, tab: amount });
  }

  await rpc("company_fee_payment_run_save", { p_checked: checked, p_added: added, p_problems: problems });
  return { checked, added, problems };
}
