"use client";

// Stage 4 on the company page: card, limit, payments, and what the check of Stripe found.
// Layout: claude.ai/artifact/PSNC2JR53Cg9qich2uMJT4, artboards 6 to 9.

import { useEffect, useState } from "react";
import { getPaybackRides, recordPayment, recordReturn, setCharging, setLimit, setPayback, tryCardAgain } from "@/app/(app)/[slug]/tab/actions";
import { canRecordReturn, paymentProblemText, rideFeeId } from "@/lib/feePaymentText";
import type { PaymentProblem } from "@/lib/feePaymentCheck";
import type { CardLabel, PaybackRide, TabCompany, TabFailing, TabPayment } from "@/lib/tab";
import { Modal, button, card, cents, dayIn, input, monthName, plainDay, primary, toCents } from "./shared";

const th = "px-4 py-2.5 font-medium";
const td = "px-4 py-2.5 align-top";
const link = "text-indigo-300 underline hover:text-indigo-200";
export type Dialog = "payment" | "limit" | "pause" | "retry" | "payback" | null;

const BRANDS: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover" };
export const cardName = (c: CardLabel) => `${BRANDS[c.brand ?? ""] ?? "Card"} ••${c.last4 ?? "????"}`;
/** "$200"; cents only when there are some. */
const round = (n: number, currency: string) => cents(n, currency).replace(/\.00$/, "");
const today = (timeZone: string) => new Date().toLocaleDateString("en-CA", { timeZone });

export function PaymentProblems({
  slug, problems, timeZone, onDone,
}: { slug: string; problems: PaymentProblem[]; timeZone: string; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (problems.length === 0) return null;
  const record = async (p: PaymentProblem) => {
    setBusy(p.ref);
    const res = await recordReturn(slug, {
      companyId: p.company_id!, chargeId: p.charge_id!, ref: p.ref!, amount: p.stripe!,
      reason: p.problem === "refund_not_on_tab" ? "Refund at Stripe" : "Dispute lost",
    });
    setBusy(null);
    if (res.ok) onDone();
    else setError(res.error);
  };
  return (
    <section aria-label="Payment problems" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm">
      <ul className="divide-y divide-red-900/60">
        {problems.map((p) => {
          const t = paymentProblemText(p);
          return (
            <li key={`${p.intent}${p.problem}${p.ref}`} className="flex flex-wrap items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
              <div>
                <p className="font-semibold text-red-200">{t.what}, {dayIn(p.at, timeZone)}</p>
                <p className="mt-1 text-red-300">{t.says}</p>
              </div>
              {canRecordReturn(p) ? (
                <button
                  onClick={() => record(p)}
                  disabled={busy !== null}
                  className="h-11 rounded-md bg-red-600 px-4 font-semibold text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {busy === p.ref ? "Saving…" : "Record it"}
                </button>
              ) : rideFeeId(p) ? (
                <span className="font-mono text-xs text-red-200">{rideFeeId(p)}</span>
              ) : (
                <StripeLink intent={p.intent} text="Open at Stripe" />
              )}
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="mt-2 text-red-200">{error}</p>}
    </section>
  );
}

function StripeLink({ intent, text }: { intent: string; text: string }) {
  // Opens in whichever mode the account's dashboard is in; Stripe sends a test id to test mode.
  return (
    <a href={`https://dashboard.stripe.com/payments/${intent}`} target="_blank" rel="noreferrer" className={link}>
      {text}
    </a>
  );
}

/** What happens next by itself, or what is needed instead. */
function nextStep(f: TabFailing): string {
  if (f.card === "finished") return "The card is finished, they have to add another";
  if (f.card === "worn") return "Too many declines, they have to add another card";
  if (f.card === "confirm") return "Their bank wants them to confirm it with Pay now";
  if (f.card === "new") return "A new card, tried within the hour";
  return f.next_try ? `Next try ${plainDay(f.next_try)}` : "No more automatic tries";
}

export function BillingCards({ co, onOpen, children }: { co: TabCompany; onOpen: (d: Dialog) => void; children?: React.ReactNode }) {
  const [y, m] = today(co.time_zone).split("-").map(Number);
  const first = new Date(Date.UTC(y, m, 1)).toLocaleDateString("en-CA", { month: "short", day: "numeric", timeZone: "UTC" });
  const f = co.failing;
  const failed = !!f || co.charge?.state === "failed";
  const owedNote =
    co.balance <= 0 ? (co.balance < 0 ? "A credit, comes off the next fees" : "Nothing to pay")
    : co.charge?.state === "open" ? "A payment is being checked"
    : f ? `Not paid since ${dayIn(f.since, co.time_zone)}. ${f.day <= 7 ? `Day ${f.day} of 7` : `${f.day} days`}`
    : failed ? "Not paid: the card was declined"
    : !co.card ? "No card to charge"
    : !co.charging ? "Not charged while paused"
    : `Charged on ${first}, or at the limit`;
  const box = `${card} p-4 text-sm`;
  const big = "mt-2 text-2xl font-semibold text-zinc-100";
  return (
    <section className="grid grid-cols-[repeat(auto-fit,minmax(190px,1fr))] gap-4">
      <div className={box}>
        <p className="text-zinc-400">Owed now</p>
        <p className={big}>{cents(co.balance, co.currency)}</p>
        <p className={`mt-1 ${failed ? "text-red-300" : "text-zinc-400"}`}>{owedNote}</p>
      </div>
      <div className={box}>
        <p className="text-zinc-400">From card rides</p>
        <p className={big}>{co.payback.on ? `Up to ${co.payback.percent}%` : "Off"}</p>
        <p className={`mt-1 ${co.payback.on && !co.payback.taking ? "text-amber-300" : "text-zinc-400"}`}>
          {!co.payback.on ? "Card rides pay nothing towards it"
            : co.payback.taking ? "Of each card fare, until nothing is owed"
            : !co.charging ? "Not while charging is paused"
            : "Starts when the company accepts the terms"}
        </p>
        <button onClick={() => onOpen("payback")} aria-label="Change what card rides pay" className={`mt-2.5 ${link}`}>Change</button>
      </div>
      <div className={box}>
        <p className="text-zinc-400">Card</p>
        <p className={big}>{co.card ? cardName(co.card) : "None yet"}</p>
        <p className={`mt-1 ${failed ? "text-red-300" : co.charging ? "text-zinc-400" : "text-amber-300"}`}>
          {!co.charging ? "Charging is paused"
            : f ? `Declined ${f.declined_at ? dayIn(f.declined_at, co.time_zone) : ""}${co.charge?.error ? ` (${co.charge.error})` : ""}, ${f.declines === 1 ? "1 try" : `${f.declines} tries`}. ${nextStep(f)}`
            : failed ? `Declined ${co.charge!.tried_at ? dayIn(co.charge!.tried_at, co.time_zone) : ""} (${co.charge!.error ?? "no reason given"})`
            : co.card ? `Expires ${String(co.card.exp_month).padStart(2, "0")}/${String(co.card.exp_year).slice(-2)}`
            : "The company adds it in its dashboard"}
        </p>
        <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-2">
          {/* Not offered when it cannot work; the database refuses those too. */}
          {f && co.charging && co.balance >= 50 && co.charge?.state !== "open" && (f.card === "retry" || f.card === "new") && (
            <button onClick={() => onOpen("retry")} className={link}>Try the card again</button>
          )}
          <button onClick={() => onOpen("pause")} className={link}>
            {co.charging ? "Pause charging" : "Resume charging"}
          </button>
        </div>
      </div>
      <div className={box}>
        <p className="text-zinc-400">Limit</p>
        <p className={big}>{round(co.limit, co.currency)}</p>
        <p className="mt-1 text-zinc-400">Charged as soon as the tab reaches it</p>
        <button onClick={() => onOpen("limit")} className={`mt-2.5 ${link}`}>Change</button>
      </div>
      {children}
    </section>
  );
}

function describePayment(p: TabPayment): { what: string; note: string } {
  const by = p.by ? ` By ${p.by}` : "";
  if (p.kind === "payback") return { what: `${p.rides} card ride${p.rides === 1 ? "" : "s"}`, note: "Taken with the fare" };
  if (p.kind === "payment_received") return { what: "Recorded by hand", note: `“${p.reason}”${by}` };
  if (p.kind === "charge_returned") return { what: `Went back to ${cardName(p)}`, note: `${p.reason}.${by}` };
  const why = p.why === "limit" ? "Reached the limit" : p.why === "month_end" ? "After the month ended" : p.why === "retry" ? "Tried again after a decline" : "Pay now";
  return { what: cardName(p), note: p.source === "automatic" ? `${why}, added by the check` : why };
}

export function PaymentsTable({ slug, co }: { slug: string; co: TabCompany }) {
  const [month, setMonth] = useState<string | null>(null);
  return (
    <section className="space-y-3">
      <h2 className="font-semibold text-zinc-100">Payments</h2>
      {co.payments.length === 0 ? (
        <p className={`${card} p-4 text-sm text-zinc-400`}>None yet.</p>
      ) : (
        <div className={`${card} overflow-x-auto`}>
          <table className="w-full min-w-[640px] text-left text-sm tabular-nums">
            <thead>
              <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                <th className={th}>Date</th>
                <th className={th}>What</th>
                <th className={`${th} text-right`}>Amount</th>
                <th className={`${th} text-right`}>Details</th>
              </tr>
            </thead>
            <tbody>
              {co.payments.map((p) => {
                const d = describePayment(p);
                return (
                  <tr key={p.id} className="border-b border-zinc-800 last:border-0">
                    <td className={`${td} whitespace-nowrap`}>{p.kind === "payback" ? monthName(p.month) : dayIn(p.at, co.time_zone)}</td>
                    <td className={td}>
                      <div>{d.what}</div>
                      <div className="text-[13px] text-zinc-400">{d.note}</div>
                    </td>
                    <td className={`${td} text-right font-semibold text-zinc-100`}>{cents(p.amount, co.currency)}</td>
                    <td className={`${td} whitespace-nowrap text-right`}>
                      {p.kind === "payback" ? (
                        <button onClick={() => setMonth(p.month)} aria-label={`See the rides of ${monthName(p.month)}`} className={link}>See rides</button>
                      ) : (
                        p.intent && <StripeLink intent={p.intent} text="Open at Stripe" />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {month && <PaybackRides slug={slug} co={co} month={month} onClose={() => setMonth(null)} />}
    </section>
  );
}

function PaybackRides({ slug, co, month, onClose }: { slug: string; co: TabCompany; month: string; onClose: () => void }) {
  const [rides, setRides] = useState<PaybackRide[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    getPaybackRides(slug, { companyId: co.company_id, month }).then((res) => {
      if (!live) return;
      if (res.ok) setRides(res.data);
      else setError(res.error);
    });
    return () => {
      live = false;
    };
  }, [slug, co.company_id, month]);
  const plain = (n: number) => (n / 100).toFixed(2);
  return (
    <Modal onClose={onClose} label={`Card rides of ${monthName(month)}`}>
      <div>
        <h2 className="text-lg font-semibold">Card rides that paid towards the tab</h2>
        <p className="mt-1 text-zinc-400">{co.company_name}, {monthName(month)}</p>
      </div>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {!rides && !error && <p className="text-zinc-400">Loading…</p>}
      {rides && (
        <div className="max-h-[60vh] overflow-auto rounded-xl border border-zinc-700">
          <table className="w-full text-left tabular-nums">
            <thead className="sticky top-0 bg-zinc-900">
              <tr className="border-b border-zinc-700 text-xs text-zinc-400">
                <th className={th}>Date</th>
                <th className={th}>Ride</th>
                <th className={`${th} text-right`}>Fare</th>
                <th className={`${th} text-right`}>To the tab</th>
              </tr>
            </thead>
            <tbody>
              {rides.map((r) => (
                <tr key={r.ride_id} className="border-b border-zinc-800">
                  <td className={`${td} whitespace-nowrap`}>{dayIn(r.at, co.time_zone)}</td>
                  <td className={td}>
                    <div>{r.ride_ref ?? "No number"}</div>
                    <div className="text-[13px] text-zinc-400">
                      {r.paid_by === "account" ? (r.account_name ?? "Business") : "Passenger"}’s card{r.service === "delivery" && ", delivery"}
                    </div>
                  </td>
                  <td className={`${td} text-right`}>{r.fare == null ? "" : plain(r.fare)}</td>
                  <td className={`${td} text-right font-semibold`}>{plain(r.amount)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-semibold">
                <td className={td}>Total</td>
                <td />
                <td />
                <td className={`${td} text-right`}>{cents(rides.reduce((s, r) => s + r.amount, 0), co.currency)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <div className="flex justify-end">
        <button onClick={onClose} className={button}>Close</button>
      </div>
    </Modal>
  );
}

export function BillingDialog({
  slug, co, open, onClose, onDone,
}: { slug: string; co: TabCompany; open: Exclude<Dialog, null>; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(() => today(co.time_zone));
  const [reason, setReason] = useState("");
  // One key per opening: a second click, or a retry after a lost answer, records nothing twice.
  const [key] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = toCents(amount);
  const [on, setOn] = useState(co.payback.on);
  const [percent, setPercent] = useState(String(co.payback.percent));

  const save = async (go: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    setError(null);
    const res = await go();
    if (res.ok) return onDone();
    setError(res.error);
    setBusy(false);
  };
  const footer = (label: string, ready: boolean, go: () => Promise<{ ok: true } | { ok: false; error: string }>) => (
    <>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <div className="flex flex-wrap justify-end gap-3">
        <button onClick={onClose} className={button}>Cancel</button>
        <button onClick={() => save(go)} disabled={busy || !ready} className={primary}>{busy ? (open === "retry" ? "Charging…" : "Saving…") : label}</button>
      </div>
    </>
  );
  const note = "rounded-lg bg-zinc-800 p-4";

  if (open === "payment")
    return (
      <Modal onClose={onClose} label="Record a payment">
        <div>
          <h2 className="text-lg font-semibold">Record a payment</h2>
          <p className="mt-1 text-zinc-400">
            {co.company_name} owes {cents(co.balance, co.currency)}. For money that came by e-transfer, cheque or cash.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1.5 block">Amount</span>
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={input} />
          </label>
          <label className="block">
            <span className="mb-1.5 block">Date it arrived</span>
            <input type="date" max={today(co.time_zone)} value={date} onChange={(e) => setDate(e.target.value)} className={`${input} [color-scheme:dark]`} />
          </label>
        </div>
        <label className="block">
          <span className="mb-1.5 block">Reason (required, only Vellon sees it)</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="E-transfer, reference" className={input} maxLength={300} />
        </label>
        {!!n && (
          <p className={note}>
            {n > co.balance ? "They will have a credit of " : "They will owe "}
            <strong>{cents(Math.abs(co.balance - n), co.currency)}</strong>. A payment cannot be edited or deleted.
          </p>
        )}
        {footer(n ? `Record ${cents(n, co.currency)}` : "Record", !!n && !!date && !!reason.trim(), () =>
          recordPayment(slug, { companyId: co.company_id, amount: n!, date, reason, key }))}
      </Modal>
    );

  if (open === "limit")
    return (
      <Modal onClose={onClose} label="Change the limit">
        <div>
          <h2 className="text-lg font-semibold">Change the limit</h2>
          <p className="mt-1 text-zinc-400">{co.company_name} is charged as soon as its tab reaches the limit.</p>
        </div>
        <label className="block">
          <span className="mb-1.5 block">New limit</span>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={input} />
          <span className="mt-1 block text-[13px] text-zinc-400">Now {round(co.limit, co.currency)}</span>
        </label>
        <p className={note}>
          It applies <strong>right away</strong>.
          {!!n && n >= 500 && co.balance >= n && co.card && co.charging &&
            ` They owe ${cents(co.balance, co.currency)}, so their card is charged within the hour.`}
        </p>
        {footer(n ? `Change it to ${round(n, co.currency)}` : "Change it", !!n && n !== co.limit, () =>
          setLimit(slug, { companyId: co.company_id, from: co.limit, limit: n! }))}
      </Modal>
    );

  if (open === "payback") {
    const typed = /^\d{1,2}$/.test(percent.trim()) ? Number(percent) : 0;
    const good = typed >= 1 && typed <= 50;
    const changed = on !== co.payback.on || (on && typed !== co.payback.percent);
    return (
      <Modal onClose={onClose} label="Card rides pay towards the tab">
        <div>
          <h2 className="text-lg font-semibold">Card rides pay towards the tab</h2>
          <p className="mt-1 text-zinc-400">For {co.company_name} only. The passenger and the driver never see it.</p>
        </div>
        <label className="flex min-h-11 items-center gap-2.5">
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-[18px] w-[18px] accent-indigo-600" />
          On
        </label>
        {on && (
          <label className="block">
            <span className="mb-1.5 block">Most taken from one fare</span>
            <span className="flex items-center gap-2">
              <input inputMode="numeric" value={percent} onChange={(e) => setPercent(e.target.value)} className={`${input} !w-24`} maxLength={2} />
              %, 50 at most
            </span>
          </label>
        )}
        {on && !good && <p role="alert" className="text-red-300">Type a whole number from 1 to 50.</p>}
        {changed && (!on || good) && (
          <p className={note}>
            It applies <strong>right away</strong>, from the next card ride.
            {!on ? " What card rides paid so far stays paid."
              : typed !== co.payback.percent && co.card ? " The company gets an email with the new percent." : ""}
          </p>
        )}
        {footer("Save", changed && (!on || good), () =>
          setPayback(slug, { companyId: co.company_id, from: { on: co.payback.on, percent: co.payback.percent }, on, percent: on ? typed : co.payback.percent }))}
      </Modal>
    );
  }

  if (open === "retry")
    return (
      <Modal onClose={onClose} label="Try the card again">
        <div>
          <h2 className="text-lg font-semibold">Try the card again?</h2>
          <p className="mt-1 text-zinc-300">
            This charges <strong>{cents(co.balance, co.currency)}</strong> to {co.company_name}’s {co.card ? cardName(co.card) : "card"} now.
          </p>
          <p className="mt-2 text-zinc-400">
            Their admins get an email with the result.
            {co.failing?.next_try && ` If it is declined, the try on ${plainDay(co.failing.next_try)} still happens.`}
          </p>
        </div>
        {error ? (
          // One click, one try: too many declines and banks refuse good payments too.
          <>
            <p role="alert" className="text-red-300">{error}</p>
            <div className="flex justify-end">
              <button onClick={onDone} className={button}>Close</button>
            </div>
          </>
        ) : footer(`Charge ${cents(co.balance, co.currency)}`, true, () =>
          tryCardAgain(slug, { companyId: co.company_id, amount: co.balance }))}
      </Modal>
    );

  return (
    <Modal onClose={onClose} label={co.charging ? "Pause charging" : "Resume charging"}>
      <div>
        <h2 className="text-lg font-semibold">
          {co.charging ? `Pause charging ${co.company_name}?` : `Resume charging ${co.company_name}?`}
        </h2>
        <p className="mt-1 text-zinc-300">
          {co.charging
            ? "Its card is not charged and Pay now stops working. The tab keeps counting. A payment already started still finishes."
              + (co.failing ? " The 7 days end: after you resume, the next charge starts again at day 0." : "")
            : `It owes ${cents(co.balance, co.currency)}. Its card is charged at the limit and after each month again.`}
        </p>
      </div>
      {footer(co.charging ? "Pause charging" : "Resume charging", true, () =>
        setCharging(slug, { companyId: co.company_id, on: !co.charging }))}
    </Modal>
  );
}
