// The countries a taxi company can operate in, for onboarding and Edit.
// Currency and unit mirror mgcj-app supabase/functions/_shared/countryProfiles.ts
// and must match a row of mgcj's CHECK companies_country_supported.
//
// A row here does NOT open a country. The database alone decides that (that
// CHECK, and companies_timezone_allowed), so a closed one is offered and then
// refused with a clear message.

export type CountryCode = "CA" | "US" | "GB" | "IE" | "FR";

export type Country = {
  code: CountryCode;
  name: string;
  /** ISO 4217, upper case. Stripe takes it lower-cased. */
  currency: "CAD" | "USD" | "GBP" | "EUR";
  distanceUnit: "km" | "mi";
  /** Stripe account default locale. */
  stripeLocale: string;
  timezones: ReadonlyArray<{ zone: string; label: string }>;
};

export const COUNTRIES: ReadonlyArray<Country> = [
  {
    code: "CA",
    name: "Canada",
    currency: "CAD",
    distanceUnit: "km",
    stripeLocale: "en-CA",
    timezones: [
      { zone: "America/St_Johns", label: "Newfoundland (St. John's)" },
      { zone: "America/Halifax", label: "Atlantic (Halifax)" },
      { zone: "America/Toronto", label: "Eastern (Toronto)" },
      { zone: "America/Winnipeg", label: "Central (Winnipeg)" },
      { zone: "America/Regina", label: "Saskatchewan (Regina, no DST)" },
      { zone: "America/Edmonton", label: "Mountain (Edmonton)" },
      { zone: "America/Vancouver", label: "Pacific (Vancouver)" },
      { zone: "America/Whitehorse", label: "Yukon (Whitehorse, no DST)" },
    ],
  },
  {
    code: "US",
    name: "United States",
    currency: "USD",
    distanceUnit: "mi",
    stripeLocale: "en-US",
    timezones: [
      { zone: "America/New_York", label: "Eastern (New York)" },
      { zone: "America/Chicago", label: "Central (Chicago)" },
      { zone: "America/Denver", label: "Mountain (Denver)" },
      { zone: "America/Phoenix", label: "Arizona (Phoenix, no DST)" },
      { zone: "America/Los_Angeles", label: "Pacific (Los Angeles)" },
      { zone: "America/Anchorage", label: "Alaska (Anchorage)" },
      { zone: "Pacific/Honolulu", label: "Hawaii (Honolulu, no DST)" },
    ],
  },
  {
    code: "GB",
    name: "United Kingdom",
    currency: "GBP",
    distanceUnit: "mi",
    stripeLocale: "en-GB",
    timezones: [{ zone: "Europe/London", label: "United Kingdom (London)" }],
  },
  {
    code: "IE",
    name: "Ireland",
    currency: "EUR",
    distanceUnit: "km",
    stripeLocale: "en-IE",
    timezones: [{ zone: "Europe/Dublin", label: "Ireland (Dublin)" }],
  },
  {
    code: "FR",
    name: "France",
    currency: "EUR",
    distanceUnit: "km",
    stripeLocale: "fr-FR",
    timezones: [{ zone: "Europe/Paris", label: "France (Paris)" }],
  },
];

/** NULL for a country this console does not know. Never fall back to Canada. */
export function countryOf(code: string | null | undefined): Country | null {
  return COUNTRIES.find((c) => c.code === code) ?? null;
}

// ── Rates per km / per mile ─────────────────────────────────────────
// mgcj always stores a rate per KM (companies.rate_per_km, 6 decimals) and
// prices in km. A company that works in miles types and reads it per mile.
// Same arithmetic as mgcj-dashboard src/lib/companyUnits.ts.

const KM_PER_MILE = 1.609344;

/** "km" or "mile", for a label. */
export function unitWord(unit: string): string {
  return unit === "mi" ? "mile" : "km";
}

/** A stored per-km rate, in the company's own unit. */
export function rateFromKm(perKm: number, unit: string): number {
  return unit === "mi" ? Number((perKm * KM_PER_MILE).toFixed(4)) : perKm;
}

/** A rate typed in the company's own unit, as stored. */
export function rateToKm(typed: number, unit: string): number {
  return unit === "mi" ? Number((typed / KM_PER_MILE).toFixed(6)) : typed;
}
