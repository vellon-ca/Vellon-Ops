"use server";

import { requirePlatformOwner } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit";
import { loadSpoke, spokeSupabase, type Spoke } from "@/lib/connectors/spoke";

// Which countries accept NEW companies, and a checklist per country. Both live
// in the spoke (mgcj 20270106000000), so dev and prod each have their own. The
// checklist blocks nothing: it is a guide.

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export type ChecklistItem = {
  key: string;
  label: string;
  detail: string | null;
  important: boolean;
  doneAt: string | null;
  note: string | null;
};

export type CountryRow = {
  code: string;
  name: string;
  currency: string;
  distanceUnit: string;
  isOpen: boolean;
  changedAt: string | null;
  companies: number;
  zones: string[];
  checklist: ChecklistItem[];
};

const readError = (spoke: Spoke, message: string) =>
  `Could not read the countries on "${spoke.name}" (${message}). ` +
  `It needs mgcj migration 20270106000000_country_switch.sql applied to that project.`;

export async function getCountries(
  slug: string,
): Promise<Result<{ production: boolean; countries: CountryRow[] }>> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  const mgcj = spokeSupabase(spoke);
  const [countries, zones, checklist] = await Promise.all([
    mgcj
      .from("countries")
      .select("code, name, currency, distance_unit, is_open, changed_at")
      .order("sort"),
    mgcj.from("country_time_zones").select("country, zone"),
    mgcj
      .from("country_checklist")
      .select("country, key, label, detail, important, done_at, note")
      .order("sort"),
  ]);
  const failed = countries.error ?? zones.error ?? checklist.error;
  if (failed) return { ok: false, error: readError(spoke, failed.message) };

  const counts = await Promise.all(
    (countries.data ?? []).map((c) =>
      mgcj.from("companies").select("id", { count: "exact", head: true }).eq("country", c.code),
    ),
  );
  const badCount = counts.find((c) => c.error || c.count === null);
  if (badCount)
    return { ok: false, error: `Could not count the companies (${badCount.error?.message ?? "no answer"}).` };

  return {
    ok: true,
    data: {
      production: spoke.environment === "prod",
      countries: (countries.data ?? []).map((c, i) => ({
        code: c.code,
        name: c.name,
        currency: c.currency,
        distanceUnit: c.distance_unit,
        isOpen: c.is_open,
        changedAt: c.changed_at,
        companies: counts[i].count!,
        zones: (zones.data ?? []).filter((z) => z.country === c.code).map((z) => z.zone),
        checklist: (checklist.data ?? [])
          .filter((l) => l.country === c.code)
          .map((l) => ({
            key: l.key,
            label: l.label,
            detail: l.detail,
            important: l.important,
            doneAt: l.done_at,
            note: l.note,
          })),
      })),
    },
  };
}

/** Codes only, for onboarding. */
export async function getOpenCountries(slug: string): Promise<Result<string[]>> {
  await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  const { data, error } = await spokeSupabase(spoke)
    .from("countries")
    .select("code")
    .eq("is_open", true);
  if (error) return { ok: false, error: readError(spoke, error.message) };
  return { ok: true, data: (data ?? []).map((c) => c.code) };
}

export async function setCountryOpen(
  slug: string,
  code: string,
  open: boolean,
): Promise<Result<{ isOpen: boolean; changedAt: string }>> {
  const owner = await requirePlatformOwner();
  const spoke = await loadSpoke(slug);
  const changedAt = new Date().toISOString();
  const mgcj = spokeSupabase(spoke);

  // What was still unticked goes in the log: the checklist does not block.
  const left = open
    ? await mgcj.from("country_checklist").select("key").eq("country", code).is("done_at", null)
    : null;
  if (left?.error) return { ok: false, error: left.error.message };

  // Only from the other state, so a stale screen cannot log a change twice.
  const { data, error } = await mgcj
    .from("countries")
    .update({ is_open: open, changed_at: changedAt, changed_by: owner.id })
    .eq("code", code)
    .eq("is_open", !open)
    .select("code");
  if (error) return { ok: false, error: error.message };
  if (!data?.length)
    return { ok: false, error: `It is already ${open ? "open" : "closed"}. Reload the page.` };

  await writeAudit({
    actorUserId: owner.id,
    projectSlug: spoke.slug,
    action: open ? "country.open" : "country.close",
    target: code,
    before: { is_open: !open },
    after: { is_open: open, ...(left ? { still_to_do: left.data.map((l) => l.key) } : {}) },
  });
  return { ok: true, data: { isOpen: open, changedAt } };
}

export async function saveChecklistItem(
  slug: string,
  code: string,
  key: string,
  input: { done: boolean; note: string },
): Promise<Result<{ doneAt: string | null; note: string | null }>> {
  const owner = await requirePlatformOwner();
  const note = input.note.trim() || null;
  if (note && note.length > 500) return { ok: false, error: "Keep the note under 500 characters." };
  const spoke = await loadSpoke(slug);
  const mgcj = spokeSupabase(spoke);

  const { data: before, error: readErr } = await mgcj
    .from("country_checklist")
    .select("done_at, done_by, note")
    .eq("country", code)
    .eq("key", key)
    .maybeSingle();
  if (readErr) return { ok: false, error: readErr.message };
  if (!before) return { ok: false, error: "That item no longer exists. Reload the page." };

  // Editing the note keeps the day it was ticked, and who ticked it.
  const doneAt = input.done ? (before.done_at ?? new Date().toISOString()) : null;
  const doneBy = input.done ? (before.done_at ? before.done_by : owner.id) : null;
  const { error } = await mgcj
    .from("country_checklist")
    .update({ done_at: doneAt, done_by: doneBy, note })
    .eq("country", code)
    .eq("key", key);
  if (error) return { ok: false, error: error.message };

  await writeAudit({
    actorUserId: owner.id,
    projectSlug: spoke.slug,
    action: "country.checklist",
    target: `${code}:${key}`,
    before: { done_at: before.done_at, note: before.note },
    after: { done_at: doneAt, note },
  });
  return { ok: true, data: { doneAt, note } };
}
