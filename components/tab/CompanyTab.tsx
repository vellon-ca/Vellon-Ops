"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fixProblem,
  getTab,
  getTabCash,
  getTabCompany,
  getTabLines,
  previewCorrection,
  saveCorrection,
  type CorrectionPreview,
  type TabData,
  type TabLines,
} from "@/app/(app)/[slug]/tab/actions";
import type { CashCompany, TabCompany, TabLine, TabProblem } from "@/lib/tab";
import { BillingCards, BillingDialog, PaymentProblems, PaymentsTable, type Dialog } from "./Payments";
import { CashDialog, CashHistory, CashTile } from "./Cash";
import { InvoiceState } from "./TabDashboard";
import { Modal, button, card, cents, dayIn, describeProblem, input, monthName, primary, toCents } from "./shared";

const th = "px-4 py-2.5 font-medium";
const td = "px-4 py-2.5 align-top";

const plain = (n: number) => (n / 100).toFixed(2);

export function CompanyTab({ slug, companyId }: { slug: string; companyId: string }) {
  const router = useRouter();
  const [data, setData] = useState<TabData | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [lines, setLines] = useState<{ month: string; data: TabLines } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fixing, setFixing] = useState<TabProblem | null>(null);
  const [correcting, setCorrecting] = useState<TabLine | null>(null);
  const [co, setCo] = useState<TabCompany | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [cash, setCash] = useState<CashCompany | null>(null);
  const [cashOpen, setCashOpen] = useState(false);

  const months = (data?.months ?? []).filter((m) => m.company_id === companyId);
  const problems = (data?.problems ?? []).filter((p) => p.company_id === companyId);
  const payProblems = (data?.payment_problems ?? []).filter((p) => p.company_id === companyId);
  const month = picked ?? months[0]?.month ?? null;
  const name = co?.company_name ?? months[0]?.company_name ?? "Company";
  const currency = co?.currency ?? months[0]?.currency ?? "CAD";

  const load = useCallback(async () => {
    const [res, own, c] = await Promise.all([getTab(slug), getTabCompany(slug, companyId), getTabCash(slug, companyId)]);
    if (res.ok) setData(res.data);
    if (own.ok) setCo(own.data);
    if (c.ok) setCash(c.data);
    setError(!res.ok ? res.error : !own.ok ? own.error : !c.ok ? c.error : null);
  }, [slug, companyId]);

  // Only the latest request may land: a slow month must not replace a newer one.
  const latest = useRef(0);
  const loadLines = useCallback(
    async (m: string) => {
      const mine = ++latest.current;
      const res = await getTabLines(slug, { companyId, month: m });
      if (mine !== latest.current) return;
      if (res.ok) setLines({ month: m, data: res.data });
      else setError(res.error);
    },
    [slug, companyId],
  );

  useEffect(() => {
    load();
  }, [load]);
  // Follows `data` too, so the lines are read again whenever the totals are.
  useEffect(() => {
    if (month) loadLines(month);
  }, [month, data, loadLines]);

  const done = () => {
    setFixing(null);
    setCorrecting(null);
    setDialog(null);
    setCashOpen(false);
    load();
    router.refresh();
  };

  const shown = lines && lines.month === month ? lines.data : null;
  const problemOf = (l: TabLine) => problems.find((p) => p.line_id === l.id);
  const sum = (k: "fee" | "booking" | "tax" | "total") => (shown?.lines ?? []).reduce((s, l) => s + l[k], 0);
  const fares = (shown?.lines ?? []).reduce((s, l) => s + (l.fare ?? 0), 0);

  return (
    <div className="space-y-6">
      <div>
        <Link href={`/${slug}/tab`} className="text-sm text-indigo-300 underline hover:text-indigo-200">
          &larr; All companies
        </Link>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold text-zinc-100">{name}</h1>
          {co && <button onClick={() => setDialog("payment")} className={button}>Record a payment</button>}
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm text-red-200">
          {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-zinc-400">Loading…</p>}

      {problems.length > 0 && (
        <section aria-label="Problems found" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm">
          <p className="font-semibold text-red-200">
            {problems.length === 1 ? "1 problem" : `${problems.length} problems`}. No month can be closed or invoiced until it is
            fixed.
          </p>
          <ul className="mt-2 divide-y divide-red-900/60">
            {problems.map((p, i) => {
              const d = describeProblem(p);
              return (
                <li key={i} className="flex flex-wrap items-center justify-between gap-3 py-2 text-red-200">
                  <span>
                    {d.what}
                    {p.occurred_at && ` on ${dayIn(p.occurred_at, p.time_zone)}`}. {d.says}
                  </span>
                  {p.line_id && p.want && (
                    <button
                      onClick={() => setFixing(p)}
                      className="h-11 rounded-md bg-red-600 px-4 font-semibold text-white hover:bg-red-500"
                    >
                      Look at it
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {co && <PaymentProblems slug={slug} problems={payProblems} timeZone={co.time_zone} onDone={done} />}
      {co && (
        <BillingCards co={co} onOpen={setDialog}>
          {cash && <CashTile co={co} cash={cash} onOpen={() => setCashOpen(true)} />}
        </BillingCards>
      )}
      {co && cash && <CashHistory co={co} cash={cash} />}

      {data && months.length === 0 && <p className={`${card} p-4 text-sm text-zinc-300`}>No lines yet.</p>}

      {months.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-semibold text-zinc-100">Months</h2>
          <div className={`${card} overflow-x-auto`}>
            <table className="w-full min-w-[560px] text-left text-sm tabular-nums">
              <thead>
                <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                  <th className={th}>Month</th>
                  <th className={`${th} text-right`}>Total</th>
                  <th className={th}>State</th>
                  <th className={th}>Invoice</th>
                </tr>
              </thead>
              <tbody>
                {months.map((m) => (
                  <tr key={m.month} className="border-b border-zinc-800 last:border-0">
                    <td className={td}>
                      {m.month === month ? (
                        <span className="font-semibold">{monthName(m.month)}, showing below</span>
                      ) : (
                        <button
                          onClick={() => setPicked(m.month)}
                          className="text-indigo-300 underline hover:text-indigo-200"
                        >
                          {monthName(m.month)}
                        </button>
                      )}
                    </td>
                    <td className={`${td} text-right`}>{cents(m.total, m.currency)}</td>
                    <td className={td}>{m.closed ? "Closed" : "Open"}</td>
                    <td className={td}>
                      {!m.closed && !data!.invoices[`${companyId}|${m.month}`] && m === months[0] ? (
                        <span className="text-zinc-400">After the month ends</span>
                      ) : (
                        <InvoiceState state={data!.invoices[`${companyId}|${m.month}`] ?? "none"} covered={m.paid} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {co && <PaymentsTable slug={slug} co={co} />}

      {month && (
        <section className="space-y-3">
          <h2 className="font-semibold text-zinc-100">{monthName(month)} lines</h2>
          {!shown ? (
            <p className="text-sm text-zinc-400">Loading…</p>
          ) : (
            <>
              {sum("total") !== shown.total && (
                <p role="alert" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm text-red-200">
                  These lines do not add up to the month&rsquo;s total of {cents(shown.total, currency)}. Do not bill from
                  this page.
                </p>
              )}
              <div className={`${card} overflow-x-auto`}>
                <table className="w-full min-w-[900px] text-left text-sm tabular-nums">
                  <thead>
                    <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                      <th className={th}>Date</th>
                      <th className={th}>What</th>
                      <th className={`${th} text-right`}>Fare</th>
                      <th className={`${th} whitespace-nowrap text-right`}>Vellon %</th>
                      <th className={`${th} whitespace-nowrap text-right`}>Booking fee</th>
                      <th className={`${th} text-right`}>Tax</th>
                      <th className={`${th} text-right`}>Total</th>
                      <th className={`${th} text-right`}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.lines.map((l) => {
                      const problem = problemOf(l);
                      const { what, note } = describeLine(l, shown.time_zone);
                      return (
                        <tr key={l.id} className="border-b border-zinc-800">
                          <td className={`${td} whitespace-nowrap`}>{dayIn(l.occurred_at, shown.time_zone)}</td>
                          <td className={td}>
                            <div>{what}</div>
                            <div className="text-[13px] text-zinc-400">{note}</div>
                            {problem && <div className="text-[13px] text-red-300">{describeProblem(problem).says}</div>}
                          </td>
                          <td className={`${td} text-right`}>{l.fare == null ? "" : plain(l.fare)}</td>
                          <td className={`${td} text-right`}>{plain(l.fee)}</td>
                          <td className={`${td} text-right`}>{plain(l.booking)}</td>
                          <td className={`${td} text-right`}>{plain(l.tax)}</td>
                          <td className={`${td} text-right font-semibold ${problem ? "text-red-300" : "text-zinc-100"}`}>
                            {plain(l.total)}
                          </td>
                          <td className={`${td} text-right`}>
                            {l.kind !== "correction" && (
                              <button
                                onClick={() => (problem?.want ? setFixing(problem) : setCorrecting(l))}
                                className="whitespace-nowrap text-indigo-300 underline hover:text-indigo-200"
                              >
                                {problem?.want ? "Look at it" : "Correct"}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="font-semibold text-zinc-100">
                      <td className={td}>Total</td>
                      <td />
                      <td className={`${td} text-right`}>{plain(fares)}</td>
                      <td className={`${td} text-right`}>{plain(sum("fee"))}</td>
                      <td className={`${td} text-right`}>{plain(sum("booking"))}</td>
                      <td className={`${td} text-right`}>{plain(sum("tax"))}</td>
                      <td className={`${td} text-right`}>{cents(sum("total"), currency)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          )}
        </section>
      )}

      {co && dialog && (
        <BillingDialog slug={slug} co={co} open={dialog} onClose={() => setDialog(null)} onDone={done} />
      )}
      {co && cash?.status && cashOpen && (
        <CashDialog slug={slug} co={co} status={cash.status} onClose={() => setCashOpen(false)} onDone={done} />
      )}
      {fixing && <FixDialog slug={slug} problem={fixing} onClose={() => setFixing(null)} onDone={done} />}
      {correcting && shown && (
        <CorrectDialog
          slug={slug}
          line={correcting}
          company={name}
          currency={currency}
          timeZone={shown.time_zone}
          onClose={() => setCorrecting(null)}
          onDone={done}
        />
      )}
    </div>
  );
}

function describeLine(l: TabLine, timeZone: string): { what: string; note: string } {
  if (l.kind === "correction") {
    const of = l.corrects_kind === "statement_credit" ? "Stripe fee given back" : "ride";
    return {
      what: `Correction to the ${l.corrects_at ? dayIn(l.corrects_at, timeZone) : ""} ${of}`,
      note: `“${l.reason}” By ${l.created_by}`,
    };
  }
  const extra = [l.corrected && "corrected", l.source === "automatic" && "added by the nightly check"];
  if (l.kind === "statement_credit")
    return {
      what: "Stripe fee given back",
      note: [`${l.account_name ?? "Business"}’s monthly statement, paid by card`, ...extra].filter(Boolean).join(", "),
    };
  const noun = l.service === "delivery" ? "delivery" : "ride";
  return {
    what: l.paid_by === "cash" ? `Cash ${noun}` : `Business account ${noun}`,
    note: [
      l.paid_by !== "cash" && l.account_name,
      `${l.fee_percent}%`,
      l.no_booking_fee && "no booking fee at this pickup",
      ...extra,
    ]
      .filter(Boolean)
      .join(", "),
  };
}

function FixDialog({
  slug, problem: p, onClose, onDone,
}: { slug: string; problem: TabProblem; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = p.now!;
  const want = p.want!;
  const diff = want.total - now.total;
  const parts: [string, "fee" | "fee_tax" | "booking" | "booking_tax"][] = [
    [p.fee_percent == null ? "Vellon %" : `Vellon ${p.fee_percent}%`, "fee"],
    ["Tax on it", "fee_tax"],
    ["Booking fee before tax", "booking"],
    ["Tax inside it", "booking_tax"],
  ];
  const signed = (n: number) => (n > 0 ? "+" : "") + cents(n, p.currency);

  const save = async () => {
    setBusy(true);
    const res = await fixProblem(slug, { lineId: p.line_id!, seen: p.tab!, expected: p.expected!, reason });
    if (res.ok) return onDone();
    setError(res.error);
    setBusy(false);
  };

  return (
    <Modal onClose={onClose} label="Fix a problem the check found">
      <div>
        <h2 className="text-lg font-semibold">This line does not match</h2>
        <p className="mt-1 text-zinc-400">
          {p.company_name}, {describeProblem(p).what.toLowerCase()}
          {p.occurred_at && ` on ${dayIn(p.occurred_at, p.time_zone)}`}
          {p.fare != null && `, fare ${cents(p.fare, p.currency)}`}
        </p>
      </div>
      <PartsTable
        head={["Part", "On the tab", "The check", "Difference"]}
        rows={parts.map(([label, k]) => ({
          label, cells: [plain(now[k]), plain(want[k]), plain(want[k] - now[k])], bad: want[k] !== now[k],
        }))}
        total={["Total", cents(now.total, p.currency), cents(want.total, p.currency), cents(diff, p.currency)]}
      />
      <label className="block">
        <span className="mb-1.5 block">Reason (required, the company will see it)</span>
        <input value={reason} onChange={(e) => setReason(e.target.value)} className={input} maxLength={300} />
      </label>
      <p className="rounded-lg bg-zinc-800 p-4">
        This adds a new line of <strong>{signed(diff)}</strong>. The wrong line stays, with the correction beside it.
      </p>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <div className="flex flex-wrap justify-end gap-3">
        <button onClick={onClose} className={button}>Not now</button>
        <button onClick={save} disabled={busy || !reason.trim()} className={primary}>
          {busy ? "Saving…" : `Add the ${signed(diff)} correction`}
        </button>
      </div>
    </Modal>
  );
}

function CorrectDialog({
  slug, line, company, currency, timeZone, onClose, onDone,
}: {
  slug: string; line: TabLine; company: string; currency: string; timeZone: string;
  onClose: () => void; onDone: () => void;
}) {
  const credit = line.kind === "statement_credit";
  const [fee, setFee] = useState<string | null>(null);
  const [booking, setBooking] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  // `p` is the answer for exactly the two amounts in `key`; saving needs them to be the ones on screen.
  const [preview, setPreview] = useState<{ key: string; p: CorrectionPreview } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The total the person started from. A later change by someone else must be refused, so never refreshed.
  const [seen, setSeen] = useState<CorrectionPreview["now"] | null>(null);

  // What the line says today, corrections included: that is what the boxes start from.
  useEffect(() => {
    let live = true;
    previewCorrection(slug, { lineId: line.id, fee: line.fee, booking: line.booking_with_tax }).then((res) => {
      if (!live) return;
      if (!res.ok) return setError(res.error);
      const n = res.data.now;
      setSeen(n);
      setFee(plain(n.fee));
      setBooking(plain(Math.abs(n.booking + n.booking_tax)));
    });
    return () => {
      live = false;
    };
  }, [slug, line]);

  const feeCents = credit ? 0 : fee == null ? null : toCents(fee);
  const typed = booking == null ? null : toCents(booking);
  const bookingCents = typed == null ? null : credit && typed !== 0 ? -typed : typed;
  const key = `${feeCents}|${bookingCents}`;

  useEffect(() => {
    if (feeCents == null || bookingCents == null || !seen) return;
    let live = true;
    const t = setTimeout(async () => {
      const res = await previewCorrection(slug, { lineId: line.id, fee: feeCents, booking: bookingCents });
      if (!live) return;
      if (res.ok) {
        setPreview({ key, p: res.data });
        setError(null);
      } else setError(res.error);
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [slug, line.id, feeCents, bookingCents, key, seen]);

  const p = preview?.key === key ? preview.p : null;
  const changes = !!p && (p.change.fee !== 0 || p.change.fee_tax !== 0 || p.change.booking !== 0 || p.change.booking_tax !== 0);
  const bookingLabel = credit ? "Stripe fee given back, tax included" : "Booking fee, tax included";

  const save = async () => {
    if (!p || !seen || feeCents == null || bookingCents == null) return;
    setBusy(true);
    const res = await saveCorrection(slug, {
      lineId: line.id, fee: feeCents, booking: bookingCents, seen: seen.total, reason,
    });
    if (res.ok) return onDone();
    setError(res.error);
    setBusy(false);
  };

  return (
    <Modal onClose={onClose} label="Correct a line">
      <div>
        <h2 className="text-lg font-semibold">Correct a line</h2>
        <p className="mt-1 text-zinc-400">
          {company}, {describeLine(line, timeZone).what.toLowerCase()} on {dayIn(line.occurred_at, timeZone)}
          {line.fare != null && `, fare ${cents(line.fare, currency)}`}
        </p>
      </div>
      <p>
        Type what the line <strong>should</strong> say. The difference and the tax are worked out for you.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        {!credit && (
          <label className="block">
            <span className="mb-1.5 block">Vellon {line.fee_percent}%, before tax</span>
            <input inputMode="decimal" value={fee ?? ""} disabled={!seen} onChange={(e) => setFee(e.target.value)} className={input} />
            {seen && <span className="mt-1 block text-[13px] text-zinc-400">Now {plain(seen.fee)}</span>}
          </label>
        )}
        <label className="block">
          <span className="mb-1.5 block">{bookingLabel}</span>
          <input inputMode="decimal" value={booking ?? ""} disabled={!seen} onChange={(e) => setBooking(e.target.value)} className={input} />
          {seen && (
            <span className="mt-1 block text-[13px] text-zinc-400">Now {plain(Math.abs(seen.booking + seen.booking_tax))}</span>
          )}
        </label>
      </div>
      {seen && (feeCents == null || bookingCents == null) && (
        <p role="alert" className="text-red-300">Type each amount like 1.50.</p>
      )}
      <label className="block">
        <span className="mb-1.5 block">Reason (required, the company will see it)</span>
        <input value={reason} onChange={(e) => setReason(e.target.value)} className={input} maxLength={300} />
      </label>
      {p && (
        <PartsTable
          head={["What this does", "Now", "Change", "After"]}
          rows={[
            ...(credit ? [] : [{
              label: "Vellon % and its tax",
              cells: [p.now, p.change, p.after].map((x) => plain(x.fee + x.fee_tax)), bad: false,
            }]),
            { label: bookingLabel, cells: [p.now, p.change, p.after].map((x) => plain(x.booking + x.booking_tax)), bad: false },
          ]}
          total={["Total", ...[p.now, p.change, p.after].map((x) => cents(x.total, currency))]}
        />
      )}
      <p className="text-zinc-300">
        Goes in the current month. A correction cannot be edited or deleted; to undo it, add another one.
      </p>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <div className="flex flex-wrap justify-end gap-3">
        <button onClick={onClose} className={button}>Cancel</button>
        <button onClick={save} disabled={busy || !changes || !reason.trim()} className={primary}>
          {busy ? "Saving…" : changes ? `Add the ${cents(p!.change.total, currency)} correction` : "Nothing to change yet"}
        </button>
      </div>
    </Modal>
  );
}

function PartsTable({
  head, rows, total,
}: { head: string[]; rows: { label: string; cells: string[]; bad: boolean }[]; total: string[] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-zinc-700">
      <table className="w-full text-left tabular-nums">
        <thead>
          <tr className="border-b border-zinc-700 text-xs text-zinc-400">
            {head.map((h, i) => (
              <th key={h} className={`${th} ${i ? "text-right" : ""}`}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className={`border-b border-zinc-800 ${r.bad ? "text-red-300" : ""}`}>
              <td className={td}>{r.label}</td>
              {r.cells.map((c, i) => (
                <td key={i} className={`${td} text-right`}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="font-semibold">
            {total.map((c, i) => (
              <td key={i} className={`${td} ${i ? "text-right" : ""}`}>{c}</td>
            ))}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
