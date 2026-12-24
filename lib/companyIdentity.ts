// A company's two derived identifiers: its slug and its card statement
// descriptor suffix. Both are DERIVED IN POSTGRES, not here.
//
// mgcj-app migrations `20261001010000_derive_company_slug.sql` and
// `20261001000000_derive_statement_descriptor.sql` own the derivation, via
// BEFORE INSERT triggers that fill only a NULL. That placement is deliberate:
// companies are created from this console AND by hand in the SQL editor, and a
// default in one of them is a default in one of them.
//
// WHAT IS DELIBERATELY ABSENT HERE: a TypeScript copy of the suffix ladder
// (strip legal-form words, then trade words, then fall back to the first word,
// then truncate). It is the kind of logic that drifts silently once it exists
// twice — the same failure as `fare.ts` having the vehicle surcharge on the
// client and not the server, which produced a quoted-high/held-low fare nobody
// complained about. So this file validates and PREVIEWS; it never predicts.
// Leave the suffix blank at creation and the database fills it.

import { countryOf } from "./countries";

/**
 * Slug preview only — the database is authoritative.
 *
 * Mirrors `derive_company_slug()`, which is a single regex and has been stable
 * since 20260929050000 backfilled every row with it. Kept because a slug field
 * with no preview is a field nobody fills in correctly, and the cost of drift
 * here is a wrong placeholder rather than a wrong stored value: leave the field
 * empty and the trigger computes the real one.
 */
export function slugPreview(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Slugs are compared case-insensitively by a unique index on lower(slug). */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validateSlug(slug: string): string | null {
  if (!slug) return null; // empty is fine — the trigger derives it
  if (slug.length > 63) return "Slug must be 63 characters or fewer.";
  if (!SLUG_PATTERN.test(slug))
    return "Slug must be lowercase letters, digits and single hyphens — no spaces, and no leading or trailing hyphen.";
  return null;
}

// ── Statement descriptor ────────────────────────────────────────────────────

/**
 * The platform account's descriptor, for PREVIEW ONLY. Measured against a real
 * Stripe charge 2026-10-01, not read off a settings page:
 *
 *   'M&G CAB'             -> 'VELLON INC.* M&G CAB'    (period kept)
 *   'WAY TOO LONG A NAME' -> 'VELLON INC* WAY TOO LO'  (period DROPPED, cut)
 *
 * Stripe composes the real line; if the account descriptor is ever changed in
 * the Stripe Dashboard this constant goes stale and the preview lies, which is
 * why nothing is computed from it.
 */
export const STATEMENT_PREFIX = "VELLON INC.";
export const SUFFIX_MAX = 10;

/**
 * What the cardholder will see. Reproduces Stripe's observed behaviour: it fits
 * prefix + "* " + suffix into 22 characters, dropping the prefix's trailing
 * period first and only then truncating the suffix.
 */
export function statementLinePreview(suffix: string): string {
  const s = suffix.trim();
  if (!s) return STATEMENT_PREFIX; // no suffix -> the bare account descriptor
  const CAP = 22;
  let prefix = STATEMENT_PREFIX;
  if (prefix.length + 2 + s.length > CAP) prefix = prefix.replace(/\.$/, "");
  return `${prefix}* ${s}`.slice(0, CAP);
}

/**
 * Mirrors the CHECK constraint `companies_statement_descriptor_suffix_check`.
 *
 * Worth duplicating where the ladder is not: it is four stable conditions, and
 * the constraint is the backstop if it ever disagrees. Validating here turns a
 * 23514 into a sentence someone can act on.
 *
 * The 10-character cap is load-bearing, not cosmetic: Stripe does NOT reject an
 * over-long suffix, it silently truncates and returns a healthy
 * `requires_capture`. Nothing downstream will ever flag a mangled statement
 * line, so this is the only place it can be caught.
 */
export function validateSuffix(suffix: string): string | null {
  const s = suffix.trim();
  if (!s) return null; // empty is fine — NULL means the bare account descriptor
  if (s.length < 2 || s.length > SUFFIX_MAX)
    return `Suffix must be 2–${SUFFIX_MAX} characters (Stripe silently truncates anything longer).`;
  if (!/[A-Za-z]/.test(s)) return "Suffix must contain at least one letter.";
  if (/[<>\\'"*]/.test(s))
    return `Stripe rejects < > \\ ' " and * — "&" is fine.`;
  return null;
}

// ── Tax ─────────────────────────────────────────────────────────────────────

/**
 * Nova Scotia since 2025-04-01, verified at CRA. The column default; shown here
 * so the form can say what "normal" is rather than leaving a bare number box.
 */
export const DEFAULT_TAX_RATE = 14;

export function validateTaxRate(rate: number): string | null {
  if (!Number.isFinite(rate)) return "Tax rate must be a number.";
  if (rate < 0 || rate > 100) return "Tax rate must be between 0 and 100.";
  return null;
}

export const TAX_LABEL_MAX = 16;

/**
 * Mirrors `companies_tax_label_check` (mgcj 20261001020000): length only, and
 * deliberately no value whitelist. `HST` / `GST` would read like safety and
 * would be a write-time failure the first time a company needs `GST + QST`.
 *
 * Note what cannot be validated anywhere: a label that is the wrong NAME for
 * the rate beside it ('GST' at 14%) satisfies every constraint. That is what
 * the preview is for.
 */
export function validateTaxLabel(label: string): string | null {
  const l = label.trim();
  if (!l) return "Tax label is required — it is printed on every receipt.";
  if (l.length < 2 || l.length > TAX_LABEL_MAX)
    return `Tax label must be 2–${TAX_LABEL_MAX} characters.`;
  return null;
}

/** Exactly how the line reads on the passenger's receipt PDF. */
export function taxLinePreview(label: string, rate: number): string {
  const l = label.trim() || "HST";
  const r = Number.isFinite(rate) ? String(Number(rate.toFixed(2))) : "?";
  return `${l} (${r}%)`;
}

/**
 * The zones a company may run on, by country (lib/countries.ts). Every
 * wall-clock time the company's apps, dashboard, SMS and receipts show is in
 * this zone, and the invoicing month (ops_revenue) is its local month.
 *
 * mgcj's CHECK companies_timezone_allowed (20261024020000) has the final say: a
 * closed list on purpose, because the mobile app's Intl polyfill throws on a
 * zone it does not carry. Today it holds the Canadian zones only.
 */
export function validateTimeZone(zone: string, country: string): string | null {
  if (!zone) return "Choose the company's time zone.";
  return countryOf(country)?.timezones.some((z) => z.zone === zone)
    ? null
    : `"${zone}" is not one of the supported time zones.`;
}

// ── Vellon's flat fees ──────────────────────────────────────────────────────

/** Per trip, in the company's currency, before tax. */
export type FlatFees = {
  vellonRideFee: number;
  courierVellonFee: number;
  courierPriorityFee: number;
  cancelVellonFee: number;
};

/** Caps mirror mgcj's CHECKs; cancellation has none there, so 100 guards typos. */
export const FLAT_FEES: ReadonlyArray<{ key: keyof FlatFees; label: string; max: number }> = [
  { key: "vellonRideFee", label: "Ride fee", max: 10 },
  { key: "courierVellonFee", label: "Courier fee", max: 10 },
  { key: "courierPriorityFee", label: "Priority fee", max: 50 },
  { key: "cancelVellonFee", label: "Cancellation fee", max: 100 },
];

export function validateFlatFees(fees: FlatFees): string | null {
  for (const f of FLAT_FEES) {
    const v = fees[f.key];
    if (!Number.isFinite(v) || v < 0 || v > f.max)
      return `${f.label} must be between 0 and ${f.max}.`;
  }
  return null;
}
