import type { PaymentProblem } from "@/lib/feePaymentCheck";
import { formatMoney } from "@/lib/money";

/** One wording for the screens and the morning email. */
export function paymentProblemText(p: PaymentProblem): { what: string; says: string } {
  const m = (n: number | null) => (n == null ? "nothing" : formatMoney(n / 100, p.currency ?? "CAD"));
  const ride = p.ride?.ref ? `Ride ${p.ride.ref}` : "The ride";
  switch (p.problem) {
    case "unknown_payment":
      return { what: "A payment nothing explains", says: `Stripe took ${m(p.stripe)}. No charge on the tab matches it.` };
    case "not_recorded":
      return { what: "A payment is not on the tab", says: `Stripe took ${m(p.stripe)}, and adding it to the tab failed.` };
    case "no_payment":
      return { what: "A payment Stripe does not have", says: `The tab says ${m(p.tab)} was paid. Stripe says it was not.` };
    case "amount_differs":
      return { what: "The amounts differ", says: `The tab says ${m(p.tab)}; Stripe says ${m(p.stripe)}.` };
    case "currency_differs":
      return { what: "The currencies differ", says: "Stripe and the tab have this payment in different currencies." };
    case "company_differs":
      return { what: "The companies differ", says: "Stripe has this payment under another company." };
    case "refund_not_on_tab":
      return { what: "A refund is not on the tab", says: `Stripe sent ${m(p.stripe)} back. Recording it means the company owes it again.` };
    case "dispute_lost_not_on_tab":
      return { what: "A lost dispute is not on the tab", says: `The bank took ${m(p.stripe)} back. Recording it means the company owes it again.` };
    case "dispute_open":
      return { what: "A payment is disputed", says: `The company’s bank wants ${m(p.stripe)} back. Answer it at Stripe before the deadline.` };
    case "return_not_at_stripe":
      return { what: "Money the tab says went back", says: `The tab says ${m(p.tab)} went back. Stripe has no such refund or dispute.` };
    case "ride_fee_differs":
      return {
        what: "The fee on a card ride differs",
        says: `${ride}: Stripe took ${m(p.stripe)}. We have ${m(p.ride?.own ?? null)} as its fee${p.ride?.payback ? ` and ${m(p.ride.payback)} towards the tab` : ""}.`,
      };
    case "ride_fee_unknown":
      return { what: "A fee no ride explains", says: `Stripe took ${m(p.stripe)} for Vellon on a card payment. No ride matches it.` };
    case "ride_fee_missing":
      return { what: "A fee Stripe does not have", says: `${ride}: we have ${m(p.tab)} taken for Vellon. Stripe has no fee on it.` };
    case "ride_fee_returned_differs":
      return { what: "A returned fee differs", says: `${ride}: Stripe sent ${m(p.stripe)} of Vellon’s fee back. We have ${m(p.tab)}.` };
  }
}
/** Paid on the company's own Stripe account, so there is no page on Vellon's to open: this id is for Stripe's search. */
export const rideFeeId = (p: PaymentProblem): string | null =>
  p.ride !== undefined ? (p.ref ?? p.intent) : null;
/** The ones "Record it" puts right. */
export const canRecordReturn = (p: PaymentProblem) =>
  (p.problem === "refund_not_on_tab" || p.problem === "dispute_lost_not_on_tab") && !!p.charge_id && !!p.ref && !!p.company_id && !!p.stripe;
