"use client";

import { useEffect, useRef } from "react";
import { formatMoney, sortCurrencies } from "@/lib/money";
import type { TabProblem } from "@/lib/tab";

export const card = "rounded-xl border border-zinc-800 bg-zinc-900/40";
export const input =
  "h-11 w-full rounded-md border border-zinc-600 bg-zinc-950 px-3 text-sm text-zinc-100";
export const button =
  "h-11 rounded-md border border-zinc-700 px-4 text-sm font-medium text-zinc-200 hover:bg-zinc-800/50 disabled:opacity-50";
export const primary =
  "h-11 rounded-md bg-indigo-600 px-4 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50";

/** Whole cents on screen, e.g. "-$0.50". */
export const cents = (n: number, currency: string) => formatMoney(n / 100, currency);

/** "1.50" -> 150. Text only, never a float; anything else is null. */
export function toCents(text: string): number | null {
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(text.trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}

export const monthName = (month: string) =>
  new Date(`${month}T00:00:00Z`).toLocaleDateString("en-CA", { month: "long", year: "numeric", timeZone: "UTC" });

export const dayIn = (iso: string, timeZone: string) =>
  new Date(iso).toLocaleDateString("en-CA", { month: "short", day: "numeric", timeZone });

/** A plain date that is already the company's own day. */
export const plainDay = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-CA", { month: "short", day: "numeric", timeZone: "UTC" });

export const addDays = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** What is still unpaid, per currency: never one sum across currencies. */
export function owedByCurrency(rows: { currency: string; amount: number }[]): string[] {
  const sums = new Map<string, number>();
  for (const r of rows) sums.set(r.currency, (sums.get(r.currency) ?? 0) + r.amount);
  return sortCurrencies(sums.keys()).map((c) => cents(sums.get(c)!, c));
}

export function describeProblem(p: TabProblem): { what: string; says: string } {
  const what =
    p.statement_id != null
      ? `${p.account_name ?? "Business"} monthly statement`
      : p.paid_by === "account"
        ? "Business account ride"
        : "Cash ride";
  const m = (n: number | null) => (n == null ? "nothing" : cents(n, p.currency));
  switch (p.problem) {
    case "wrong_amount":
    case "credit_wrong":
      return { what, says: `The tab says ${m(p.tab)}; the check gets ${m(p.expected)}.` };
    case "extra":
      return { what, says: `The tab has ${m(p.tab)} for something that should not be on it.` };
    case "missing":
    case "credit_missing":
      return { what, says: `Not on the tab. It should be there at ${m(p.expected)}, and adding it failed.` };
    case "no_fare":
      return { what, says: "Completed without a fare, so there is nothing to work the fee out from." };
  }
}

/** Native dialog: focus stays inside and Escape closes it. */
export function Modal({ onClose, label, children }: { onClose: () => void; label: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      onClose={onClose}
      className="m-auto w-full max-w-xl rounded-xl border border-zinc-700 bg-zinc-900 p-7 text-sm text-zinc-100 backdrop:bg-black/60"
    >
      <div className="space-y-5">{children}</div>
    </dialog>
  );
}
