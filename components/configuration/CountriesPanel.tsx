"use client";

import { useEffect, useState, useTransition } from "react";
import {
  getCountries,
  saveChecklistItem,
  setCountryOpen,
  type ChecklistItem,
  type CountryRow,
} from "@/app/(app)/[slug]/configuration/countries/actions";
import { countryOf } from "@/lib/countries";

const input =
  "w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-accent";
const plainButton =
  "rounded-md border border-zinc-700 px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-800/50 disabled:opacity-50";
const mainButton =
  "rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50";

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });

function ErrorNote({ children }: { children: string }) {
  return (
    <p role="alert" className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
      {children}
    </p>
  );
}

export function CountriesPanel({ slug }: { slug: string }) {
  const [rows, setRows] = useState<CountryRow[] | null>(null);
  const [production, setProduction] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    getCountries(slug).then((res) => {
      if (!res.ok) return setError(res.error);
      setRows(res.data.countries);
      setProduction(res.data.production);
    });
  }, [slug]);

  const patch = (code: string, change: (c: CountryRow) => CountryRow) =>
    setRows((all) => all && all.map((c) => (c.code === code ? change(c) : c)));

  return (
    <div className="max-w-2xl">
      <h1 className="text-xl font-semibold text-zinc-100">Countries</h1>
      <p className="mt-1 text-sm text-zinc-400">
        New taxi companies can only be added in an open country. Closing one leaves the companies
        already there working as usual. The checklist is a guide: you can open a country before it
        is finished.
      </p>
      {error && <ErrorNote>{error}</ErrorNote>}
      {!rows && !error && <p className="mt-6 text-sm text-zinc-400">Loading…</p>}
      {rows && (
        <ul className="mt-6 divide-y divide-zinc-800 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
          {rows.map((c) => {
            const done = c.checklist.filter((i) => i.doneAt).length;
            const open = expanded === c.code;
            return (
              <li key={c.code}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : c.code)}
                  className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition-colors hover:bg-zinc-800/50"
                >
                  <span>
                    <span className="block text-sm font-medium text-zinc-100">{c.name}</span>
                    <span className="mt-0.5 block text-sm text-zinc-400">
                      {c.companies === 1 ? "1 company" : `${c.companies} companies`}
                      {c.checklist.length > 0 && ` · ${done} of ${c.checklist.length} done`}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    <span
                      className={`text-sm font-medium ${c.isOpen ? "text-emerald-400" : "text-zinc-400"}`}
                    >
                      {c.isOpen ? "Open" : "Closed"}
                    </span>
                    <span aria-hidden="true" className={`text-zinc-400 ${open ? "rotate-90" : ""}`}>
                      &rsaquo;
                    </span>
                  </span>
                </button>
                {open && (
                  <CountryDetail slug={slug} country={c} production={production} patch={patch} />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function CountryDetail({
  slug,
  country: c,
  production,
  patch,
}: {
  slug: string;
  country: CountryRow;
  production: boolean;
  patch: (code: string, change: (c: CountryRow) => CountryRow) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const left = c.checklist.filter((i) => !i.doneAt);
  const important = left.filter((i) => i.important);
  const zoneNames = countryOf(c.code)?.timezones ?? [];

  function flip() {
    setError(null);
    startTransition(async () => {
      const res = await setCountryOpen(slug, c.code, !c.isOpen);
      if (!res.ok) return setError(res.error);
      patch(c.code, (x) => ({ ...x, ...res.data }));
      setConfirming(false);
      setTyped("");
    });
  }

  return (
    <div className="space-y-5 border-t border-zinc-800 px-5 py-5">
      <dl className="grid grid-cols-[7rem_1fr] gap-y-1.5 text-sm">
        <dt className="text-zinc-400">Currency</dt>
        <dd className="text-zinc-200">{c.currency}</dd>
        <dt className="text-zinc-400">Distances</dt>
        <dd className="text-zinc-200">{c.distanceUnit === "mi" ? "Miles" : "Kilometres"}</dd>
        <dt className="text-zinc-400">Time zones</dt>
        <dd className="text-zinc-200">
          {c.zones.map((z) => zoneNames.find((n) => n.zone === z)?.label ?? z).join(", ")}
        </dd>
        {c.changedAt && (
          <>
            <dt className="text-zinc-400">{c.isOpen ? "Opened" : "Closed"}</dt>
            <dd className="text-zinc-200">{day(c.changedAt)}</dd>
          </>
        )}
      </dl>

      {!confirming ? (
        <button type="button" className={c.isOpen ? plainButton : mainButton} onClick={() => setConfirming(true)}>
          {c.isOpen ? `Close ${c.name}` : `Open ${c.name}`}
        </button>
      ) : (
        <form
          className="space-y-3 rounded-lg border border-zinc-700 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            flip();
          }}
        >
          <p className="text-sm text-zinc-200">
            {c.isOpen
              ? "No new company can be added here until you open it again. Companies already here keep working."
              : "New companies can be added here straight away."}
          </p>
          {!c.isOpen && left.length > 0 && (
            <div className="text-sm text-zinc-300">
              <p>
                {left.length === 1 ? "1 item is" : `${left.length} items are`} not ticked yet
                {important.length > 0 ? ", including:" : "."}
              </p>
              {important.length > 0 && (
                <ul className="mt-1.5 space-y-1.5">
                  {important.map((i) => (
                    <li key={i.key}>
                      <span className="font-medium text-amber-400">{i.label}.</span> {i.detail}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {production && (
            <label className="block space-y-1.5 text-sm text-zinc-300">
              <span>This is the live system. Type {c.name} to confirm.</span>
              <input value={typed} onChange={(e) => setTyped(e.target.value)} className={input} />
            </label>
          )}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={pending || (production && typed.trim().toLowerCase() !== c.name.toLowerCase())}
              className={mainButton}
            >
              {pending ? "Saving…" : c.isOpen ? `Close ${c.name}` : `Open ${c.name}`}
            </button>
            <button
              type="button"
              disabled={pending}
              className={plainButton}
              onClick={() => {
                setConfirming(false);
                setTyped("");
                setError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}

      {c.checklist.length > 0 && (
        <div>
          <h2 className="text-sm font-medium text-zinc-100">Checklist</h2>
          <ul className="mt-2 divide-y divide-zinc-800">
            {c.checklist.map((i) => (
              <ChecklistRow
                key={i.key}
                slug={slug}
                code={c.code}
                item={i}
                onSaved={(saved) =>
                  patch(c.code, (x) => ({
                    ...x,
                    checklist: x.checklist.map((y) => (y.key === i.key ? { ...y, ...saved } : y)),
                  }))
                }
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ChecklistRow({
  slug,
  code,
  item,
  onSaved,
}: {
  slug: string;
  code: string;
  item: ChecklistItem;
  onSaved: (saved: { doneAt: string | null; note: string | null }) => void;
}) {
  const [note, setNote] = useState(item.note ?? "");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function save(done: boolean, text: string) {
    setError(null);
    startTransition(async () => {
      const res = await saveChecklistItem(slug, code, item.key, { done, note: text });
      if (!res.ok) return setError(res.error);
      onSaved(res.data);
      setNote(res.data.note ?? "");
      setEditing(false);
    });
  }

  return (
    <li className="py-3">
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={!!item.doneAt}
          disabled={pending}
          onChange={(e) => save(e.target.checked, editing ? note : (item.note ?? ""))}
          className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
        />
        <span className="text-sm">
          <span className="text-zinc-100">{item.label}</span>
          {item.important && !item.doneAt && (
            <span className="ml-2 text-xs font-medium text-amber-400">Important</span>
          )}
          {item.detail && <span className="mt-0.5 block text-zinc-400">{item.detail}</span>}
        </span>
      </label>
      <div className="ml-7 mt-1 text-sm">
        {editing ? (
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              save(!!item.doneAt, note);
            }}
          >
            <input
              autoFocus
              aria-label={`Note for ${item.label}`}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={input}
            />
            <button type="submit" disabled={pending} className={plainButton}>
              Save
            </button>
            <button
              type="button"
              disabled={pending}
              className={plainButton}
              onClick={() => {
                setNote(item.note ?? "");
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <p className="text-zinc-400">
            {item.doneAt && `Done ${day(item.doneAt)}. `}
            {item.note && <span className="text-zinc-300">{item.note} </span>}
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
            >
              {item.note ? "Edit note" : "Add a note"}
            </button>
          </p>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>
    </li>
  );
}
