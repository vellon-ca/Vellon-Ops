"use client";

// Cash rides pause without a working card (mgcj 20270101000000). Here Vellon sees the state and
// can allow cash anyway. Layout: claude.ai/artifact/CGd9t7e79VqR5NytK3YvoU, artboards 45 to 47.

import { useState } from "react";
import { allowCash, endCash } from "@/app/(app)/[slug]/tab/actions";
import type { CashCompany, CashStatus, TabCompany } from "@/lib/tab";
import { Modal, addDays, button, card, dayIn, input, plainDay, primary } from "./shared";

const link = "text-indigo-300 underline hover:text-indigo-200";
const today = (timeZone: string) => new Date().toLocaleDateString("en-CA", { timeZone });
const missing = (s: CashStatus) => (s.why === "no_card" ? "no card" : "not paid");

/** One line for the list. */
export function CashState({ s }: { s: CashStatus | null | undefined }) {
  if (!s) return <span className="text-zinc-400">On</span>;
  if (s.paused) return <span className="text-red-300">Paused, {missing(s)}</span>;
  if (s.waiver)
    return (
      <span className="text-amber-300">
        {s.waiver.until ? `On until ${plainDay(s.pauses_on ? addDays(s.pauses_on, -1) : s.waiver.until)}, by Vellon` : "Allowed, no end date"}
      </span>
    );
  if (s.pauses_on) return <span className="text-amber-300">Pauses {plainDay(s.pauses_on)} if {missing(s)}</span>;
  return <span className="text-zinc-300">On</span>;
}

export function CashTile({ co, cash, onOpen }: { co: TabCompany; cash: CashCompany; onOpen: () => void }) {
  const s = cash.status;
  const [big, note, tone, action] =
    !s ? ["On", co.demo ? "Demo company, never paused" : "Pausing is not switched on yet", "text-zinc-400", null]
    : s.paused
      ? ["Paused", s.why === "no_card" ? "No card saved" : `Since ${s.since ? dayIn(s.since, co.time_zone) : "today"}, not paid`, "text-red-300", "Allow anyway"]
    : s.waiver
      ? [s.waiver.until ? `On until ${plainDay(s.pauses_on ? addDays(s.pauses_on, -1) : s.waiver.until)}` : "On, no end date",
         `Allowed by Vellon, ${s.why === "no_card" ? "still no card" : s.why === "unpaid" ? "still not paid" : "nothing is overdue now"}`, "text-amber-300", "Change or end"]
    : s.pauses_on ? ["On", `Pauses ${plainDay(s.pauses_on)} if still not paid`, "text-amber-300", "Allow anyway"]
    : ["On", "A card is saved and nothing is overdue", "text-zinc-400", null];
  return (
    <div className={`${card} p-4 text-sm`}>
      <p className="text-zinc-400">Cash rides</p>
      <p className="mt-2 text-2xl font-semibold text-zinc-100">{big}</p>
      <p className={`mt-1 ${tone}`}>{note}</p>
      {action && <button onClick={onOpen} className={`mt-2.5 ${link}`}>{action}</button>}
    </div>
  );
}

export function CashHistory({ co, cash }: { co: TabCompany; cash: CashCompany }) {
  if (cash.history.length === 0) return null;
  return (
    <section className={`${card} p-4 text-sm`}>
      <h2 className="font-semibold text-zinc-100">Cash rides, history</h2>
      <ul className="mt-1.5 divide-y divide-zinc-800">
        {cash.history.map((h, i) => (
          <li key={i} className="py-2 last:pb-0">
            {dayIn(h.at, co.time_zone)}:{" "}
            {h.kind === "paused" ? "paused, not paid after 7 days"
              : h.kind === "back" ? "paid, cash is back on"
              : <>
                  {h.until ? `allowed until ${plainDay(h.until)}` : "allowed, no end date"}. “{h.reason}”{" "}
                  <span className="text-zinc-400">
                    By {h.by}{h.ended_at && `. Ended ${dayIn(h.ended_at, co.time_zone)} by ${h.ended_by}`}
                  </span>
                </>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CashDialog({
  slug, co, status, onClose, onDone,
}: { slug: string; co: TabCompany; status: CashStatus; onClose: () => void; onDone: () => void }) {
  const now = today(co.time_zone);
  const had = status.waiver;
  const [forever, setForever] = useState(!!had && !had.until);
  const [until, setUntil] = useState(had?.until ?? addDays(now, 7));
  const [reason, setReason] = useState("");
  const [ending, setEnding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const valid = forever || (/^\d{4}-\d{2}-\d{2}$/.test(until) && until >= now);
  // Without a waiver, pauses_on is the company's own deadline: a waiver ending before it does nothing.
  const own = !had && !status.paused ? status.pauses_on : null;
  const useless = !forever && valid && !!own && addDays(until, 1) <= own;
  const save = async (go: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    setError(null);
    const res = await go();
    if (res.ok) return onDone();
    setError(res.error);
    setBusy(false);
  };
  const problem = error && <p role="alert" className="text-red-300">{error}</p>;

  if (ending)
    return (
      <Modal onClose={onClose} label="End it now">
        <div>
          <h2 className="text-lg font-semibold">End it now?</h2>
          <p className="mt-1 text-zinc-300">
            {status.why === "no_card" ? `${co.company_name} has no card, so new cash rides pause at once, phone bookings included.`
              : status.why === "unpaid" ? `If the 7 days of ${co.company_name} are over, new cash rides pause at once, phone bookings included.`
              : "Nothing changes today: a card is saved and nothing is overdue."}
          </p>
          {status.why && <p className="mt-2 text-zinc-400">They do not get an email about it.</p>}
        </div>
        {problem}
        <div className="flex flex-wrap justify-end gap-3">
          <button onClick={() => { setEnding(false); setError(null); }} className={button}>Back</button>
          <button onClick={() => save(() => endCash(slug, { companyId: co.company_id }))} disabled={busy} className={primary}>
            {busy ? "Saving…" : "End it now"}
          </button>
        </div>
      </Modal>
    );

  return (
    <Modal onClose={onClose} label="Allow cash rides">
      <div>
        <h2 className="text-lg font-semibold">{had ? "Change how long cash is allowed" : "Allow cash rides anyway"}</h2>
        <p className="mt-1 text-zinc-400">
          {co.company_name} can {status.paused ? "take cash rides again now" : "keep taking cash rides"},{" "}
          {status.why === "no_card" ? "without a card" : "without paying first"}. The tab keeps growing.
        </p>
      </div>
      <fieldset className="space-y-1">
        <legend className="mb-1.5">Until</legend>
        <label className="flex min-h-11 items-center gap-2.5">
          <input type="radio" name="until" checked={!forever} onChange={() => setForever(false)} className="size-[18px]" />
          <span className="whitespace-nowrap">The end of</span>
          <input
            type="date" aria-label="Last day" min={now} value={until}
            onChange={(e) => { setUntil(e.target.value); setForever(false); }}
            className={`${input} [color-scheme:dark]`}
          />
        </label>
        <label className="flex min-h-11 items-center gap-2.5">
          <input type="radio" name="until" checked={forever} onChange={() => setForever(true)} className="size-[18px]" />
          <span>No end date</span>
        </label>
      </fieldset>
      <label className="block">
        <span className="mb-1.5 block">Reason (required, only Vellon sees it)</span>
        <input value={reason} onChange={(e) => setReason(e.target.value)} className={input} maxLength={300} />
      </label>
      {valid && (
        <p className="rounded-lg bg-zinc-800 p-4">
          {forever ? "Cash stays on until you end this, even if a payment fails or there is no card."
            : useless ? <>This changes nothing: they already have until <strong>{plainDay(addDays(own!, -1))}</strong>.</>
            : !status.why ? <>Cash cannot pause before <strong>{plainDay(addDays(until, 1))}</strong>.</>
            : <>
                If {status.why === "no_card" ? "there is still no card" : "it is still not paid"}, cash pauses after{" "}
                <strong>{plainDay(until)}</strong>.{" "}
                {addDays(until, -2) <= now ? "We email their admins now." : "We email their admins 3 days before."}
              </>}
        </p>
      )}
      {problem}
      <div className="flex flex-wrap justify-end gap-3">
        {had && <button onClick={() => { setEnding(true); setError(null); }} className={`${button} mr-auto`}>End it now</button>}
        <button onClick={onClose} className={button}>Cancel</button>
        <button
          onClick={() => save(() => allowCash(slug, { companyId: co.company_id, until: forever ? null : until, reason }))}
          disabled={busy || !valid || useless || !reason.trim()}
          className={primary}
        >
          {busy ? "Saving…" : forever ? "Allow, no end date" : valid ? `Allow until ${plainDay(until)}` : "Allow"}
        </button>
      </div>
    </Modal>
  );
}
