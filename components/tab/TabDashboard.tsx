"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { getTab, runTabCheck, type TabData } from "@/app/(app)/[slug]/tab/actions";
import { button, card, cents, dayIn, describeProblem, monthName, owedByCurrency } from "./shared";

// Vellon's own calendar, for which two months the columns show. The amounts are
// filed by each company's month in the database, never by this.
function monthsShown(): [string, string] {
  const [y, m] = new Date()
    .toLocaleDateString("en-CA", { timeZone: "America/Halifax", year: "numeric", month: "2-digit" })
    .split("-")
    .map(Number);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return [iso(new Date(Date.UTC(y, m - 1, 1))), iso(new Date(Date.UTC(y, m - 2, 1)))];
}

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-CA", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const th = "px-4 py-2.5 font-medium";
const td = "px-4 py-2.5";

export function TabDashboard({ slug }: { slug: string }) {
  const router = useRouter();
  const [data, setData] = useState<TabData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    const res = await getTab(slug);
    if (res.ok) {
      setData(res.data);
      setError(null);
    } else setError(res.error);
  }, [slug]);

  useEffect(() => {
    load();
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load]);

  const check = async () => {
    setChecking(true);
    const res = await runTabCheck(slug);
    if (res.ok) await load();
    else setError(res.error);
    setChecking(false);
    router.refresh(); // the red number in the menu
  };

  const [thisMonth, lastMonth] = monthsShown();
  const lastRun = data?.runs[0];
  const late = !!data?.starts_on && (!lastRun || Date.now() - new Date(lastRun.ran_at).getTime() > 26 * 3_600_000);

  // A month whose invoice is marked paid is settled. Payments join the tab later
  // (stage 4); until then this is what keeps "owed" from only ever growing.
  const unpaid = (data?.months ?? []).filter((m) => data!.invoices[`${m.company_id}|${m.month}`] !== "paid");
  const companies = new Map<string, { id: string; name: string; currency: string }>();
  for (const m of data?.months ?? [])
    companies.set(m.company_id, { id: m.company_id, name: m.company_name, currency: m.currency });
  for (const p of data?.problems ?? [])
    companies.set(p.company_id, { id: p.company_id, name: p.company_name, currency: p.currency });
  const rows = [...companies.values()].sort((a, b) => a.name.localeCompare(b.name));
  const monthOf = (id: string, month: string) => data?.months.find((m) => m.company_id === id && m.month === month);

  const owed = owedByCurrency(unpaid.map((m) => ({ currency: m.currency, amount: m.total })));
  const added = owedByCurrency(
    (data?.months ?? []).filter((m) => m.month === thisMonth).map((m) => ({ currency: m.currency, amount: m.total })),
  );
  const shortMonth = (m: string) => monthName(m).split(" ")[0];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-zinc-100">The tab</h1>
          <p className="mt-1 text-sm text-zinc-400">
            What each company owes Vellon on cash and business-account rides.
          </p>
        </div>
        {data?.starts_on && (
          <button onClick={check} disabled={checking} className={button}>
            {checking ? "Checking…" : "Run the check now"}
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm text-red-200">
          {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-zinc-400">Loading…</p>}

      {data && !data.starts_on && (
        <p className={`${card} p-4 text-sm text-zinc-300`}>
          The tab is switched off here. Nothing is being recorded until a start month is set.
        </p>
      )}

      {data?.starts_on && (
        <>
          {late && (
            <p role="alert" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm font-semibold text-red-200">
              The nightly check has not run. {lastRun ? `Last time: ${when(lastRun.ran_at)}.` : "It has never run."}
            </p>
          )}
          {data.problems.length > 0 && (
            <section aria-label="Problems found" className="rounded-xl border border-red-800 bg-red-950/50 p-4 text-sm">
              <p className="font-semibold text-red-200">
                {data.problems.length === 1 ? "1 problem to look at" : `${data.problems.length} problems to look at`}
              </p>
              <ul className="mt-2 divide-y divide-red-900/60">
                {data.problems.slice(0, 20).map((p, i) => {
                  const d = describeProblem(p);
                  return (
                    <li key={i} className="flex flex-wrap items-center justify-between gap-3 py-2 text-red-200">
                      <span>
                        {p.company_name}, {d.what.toLowerCase()}
                        {p.occurred_at && ` on ${dayIn(p.occurred_at, p.time_zone)}`}. {d.says}
                      </span>
                      <Link
                        href={`/${slug}/tab/${p.company_id}`}
                        className="inline-flex h-11 items-center rounded-md bg-red-600 px-4 font-semibold text-white hover:bg-red-500"
                      >
                        Look at it
                      </Link>
                    </li>
                  );
                })}
              </ul>
              {data.problems.length > 20 && <p className="text-red-200">And {data.problems.length - 20} more.</p>}
            </section>
          )}

          <section className="grid gap-4 sm:grid-cols-3">
            <Stat label="Owed to Vellon now" values={owed} />
            <Stat label={`Added in ${shortMonth(thisMonth)} so far`} values={added} />
            <div className={`${card} p-4`}>
              <p className="text-sm text-zinc-400">Last check</p>
              <p className="mt-2 text-2xl font-semibold text-zinc-100">{lastRun ? when(lastRun.ran_at) : "Never"}</p>
              {lastRun && (
                <p className={"mt-1 text-sm " + (lastRun.problems ? "text-red-300" : "text-zinc-400")}>
                  {lastRun.problems === 0
                    ? `${lastRun.lines_checked} lines, all match`
                    : `${lastRun.problems} problem${lastRun.problems === 1 ? "" : "s"} in ${lastRun.lines_checked} lines`}
                </p>
              )}
            </div>
          </section>

          <section className="space-y-3">
            <h2 className="font-semibold text-zinc-100">Companies</h2>
            <div className={`${card} overflow-x-auto`}>
              <table className="w-full min-w-[720px] text-left text-sm tabular-nums">
                <thead>
                  <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                    <th className={th}>Company</th>
                    <th className={`${th} text-right`}>Owed now</th>
                    <th className={`${th} text-right`}>{shortMonth(thisMonth)} so far</th>
                    <th className={`${th} text-right`}>{shortMonth(lastMonth)}</th>
                    <th className={th}>{shortMonth(lastMonth)} invoice</th>
                    <th className={th}>Check</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-6 text-center text-zinc-400">
                        No lines yet.
                      </td>
                    </tr>
                  )}
                  {rows.map((c) => {
                    const last = monthOf(c.id, lastMonth);
                    const problems = data.problems.filter((p) => p.company_id === c.id).length;
                    const owes = unpaid.filter((m) => m.company_id === c.id).reduce((s, m) => s + m.total, 0);
                    return (
                      <tr key={c.id} className="border-b border-zinc-800 last:border-0">
                        <td className={td}>
                          <Link href={`/${slug}/tab/${c.id}`} className="text-indigo-300 underline hover:text-indigo-200">
                            {c.name}
                          </Link>
                        </td>
                        <td className={`${td} text-right font-semibold text-zinc-100`}>{cents(owes, c.currency)}</td>
                        <td className={`${td} text-right`}>{cents(monthOf(c.id, thisMonth)?.total ?? 0, c.currency)}</td>
                        <td className={`${td} text-right`}>
                          {last ? cents(last.total, c.currency) : <span className="text-zinc-400">No lines</span>}
                        </td>
                        <td className={td}>
                          <InvoiceState state={last && (data.invoices[`${c.id}|${lastMonth}`] ?? "none")} />
                        </td>
                        <td className={td}>
                          {problems > 0 ? (
                            <span className="font-semibold text-red-300">
                              {problems} problem{problems === 1 ? "" : "s"}
                            </span>
                          ) : (
                            <span className="text-emerald-300">Matches</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-3">
            <h2 className="font-semibold text-zinc-100">Nightly checks</h2>
            <div className={`${card} overflow-x-auto`}>
              <table className="w-full min-w-[560px] text-left text-sm tabular-nums">
                <thead>
                  <tr className="border-b border-zinc-800 text-xs text-zinc-400">
                    <th className={th}>When</th>
                    <th className={`${th} text-right`}>Lines checked</th>
                    <th className={`${th} text-right`}>Missing lines added</th>
                    <th className={`${th} text-right`}>Problems</th>
                  </tr>
                </thead>
                <tbody>
                  {data.runs.map((r) => (
                    <tr key={r.ran_at} className="border-b border-zinc-800 last:border-0">
                      <td className={td}>{when(r.ran_at)}</td>
                      <td className={`${td} text-right`}>{r.lines_checked}</td>
                      <td className={`${td} text-right`}>{r.added}</td>
                      <td className={`${td} text-right ${r.problems ? "font-semibold text-red-300" : ""}`}>{r.problems}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function Stat({ label, values }: { label: string; values: string[] }) {
  return (
    <div className={`${card} p-4`}>
      <p className="text-sm text-zinc-400">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-zinc-100">{values[0] ?? cents(0, "CAD")}</p>
      {values.length > 1 && <p className="mt-1 text-sm text-zinc-400">plus {values.slice(1).join(", ")}</p>}
    </div>
  );
}

export function InvoiceState({ state }: { state: string | undefined }) {
  if (!state) return <span className="text-zinc-400">None</span>;
  const [text, tone] =
    state === "paid" ? ["Paid", "text-zinc-300"]
    : state === "sent" ? ["Sent, not paid", "text-amber-300"]
    : state === "draft" ? ["Draft", "text-amber-300"]
    : state === "void" ? ["Void", "text-amber-300"]
    : ["Not made yet", "text-amber-300"];
  return <span className={tone}>{text}</span>;
}
