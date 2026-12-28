"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { FLAT_FEES, TAX_LABEL_MAX, slugPreview, type FlatFees } from "@/lib/companyIdentity";
import { COUNTRIES, countryOf, unitWord } from "@/lib/countries";
import { useSearchParams } from "next/navigation";
import {
  createCompany,
  createAdmin,
  createDispatchers,
  addInvites,
  getCompanyForEdit,
  type InviteResult,
  type DispatcherResult,
  type CompanyDetail,
} from "@/app/(app)/[slug]/onboarding/actions";
import { getOpenCountries } from "@/app/(app)/[slug]/configuration/countries/actions";
import { DirectAccountPanel } from "./DirectAccountPanel";

const STEPS = ["Company", "Admin", "Dispatchers", "Invites", "Stripe", "Done"] as const;

const input =
  "w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-accent";
const label = "block text-sm font-medium text-zinc-400";

type CompanyInput = {
  name: string;
  slug: string;
  platformFeePercent: number;
  baseFare: number;
  /** Per km, or per mile where the country uses miles. */
  rate: number;
  hstNumber: string;
  billingEmail: string;
  billingAddress: string;
  timezone: string;
  country: string;
  abroad?: FlatFees & { taxLabel: string; taxRatePercent: number };
};

// The first step of a resumed company that still has real work left. Company +
// Admin are the required steps; Dispatchers, Invites, and Stripe are
// optional/skippable, so we never bounce a resumed run back to step 0 or 1
// once they're done.
function resumeStep(r: CompanyDetail): number {
  if (!r.adminName) return 1; // Admin
  if (r.stripeOnboarded || r.stripeAccountId) return 4; // Stripe (ready or in-progress)
  return 2; // admin done, Stripe not started → offer dispatchers next
}

export function OnboardingWizard({ slug }: { slug: string }) {
  // Companies page links here as /onboarding?resume=<id> for anything not
  // yet fully onboarded — fetch that company and seed the wizard with it.
  const resumeId = useSearchParams().get("resume");
  const [step, setStep] = useState(0);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Only so the slug placeholder can show what the name would derive to.
  const [namePreview, setNamePreview] = useState("");

  // Drives the currency hints, the time zone list and the fields that have no
  // sensible default outside Canada.
  const [countryCode, setCountryCode] = useState("CA");
  const country = countryOf(countryCode)!;
  const abroad = country.code !== "CA";
  // Null until read, or if it could not be: nothing is greyed out then, and the
  // database still refuses a closed country.
  const [openCountries, setOpenCountries] = useState<string[] | null>(null);
  useEffect(() => {
    getOpenCountries(slug).then((res) => {
      if (res.ok) setOpenCountries(res.data);
    });
  }, [slug]);
  const isClosed = (code: string) => openCountries !== null && !openCountries.includes(code);

  // carried state
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState("");
  const [adminId, setAdminId] = useState<string | null>(null);
  const [dispatcherRows, setDispatcherRows] = useState([{ name: "", email: "" }]);
  const [dispatchersCreated, setDispatchersCreated] = useState<DispatcherResult[]>([]);
  const [invites, setInvites] = useState<InviteResult[]>([]);
  const [driverRows, setDriverRows] = useState([{ name: "", phone: "" }]);

  // Same-name guard: hold the last attempted company so "Create anyway" can
  // re-submit it with force=true.
  const [dupInput, setDupInput] = useState<CompanyInput | null>(null);

  function run<T>(fn: () => Promise<T>) {
    setError(null);
    startTransition(async () => {
      await fn();
    });
  }

  function resetWizard() {
    setStep(0);
    setCountryCode("CA");
    setCompanyId(null);
    setCompanyName("");
    setAdminId(null);
    setDispatcherRows([{ name: "", email: "" }]);
    setDispatchersCreated([]);
    setInvites([]);
    setDriverRows([{ name: "", phone: "" }]);
    setDupInput(null);
    setError(null);
  }

  // Seed the wizard from ?resume=<id>. Guard on the id itself (not object
  // identity, since we fetch fresh) so this only fires once per distinct id.
  const prevResumeId = useRef<string | null>(null);
  useEffect(() => {
    if (!resumeId || resumeId === prevResumeId.current) return;
    prevResumeId.current = resumeId;
    getCompanyForEdit(slug, resumeId).then((res) => {
      if (!res.ok) {
        setError(res.error);
        return;
      }
      const resume = res.data;
      resetWizard();
      setCompanyId(resume.id);
      setCompanyName(resume.name);
      setStep(resumeStep(resume));
    });
  }, [resumeId]);

  function submitCompany(data: CompanyInput, force: boolean) {
    run(async () => {
      const res = await createCompany(slug, {
        name: data.name,
        platformFeePercent: data.platformFeePercent,
        baseFare: data.baseFare,
        rate: data.rate,
        hstNumber: data.hstNumber,
        billingEmail: data.billingEmail,
        billingAddress: data.billingAddress,
        timezone: data.timezone,
        country: data.country,
        abroad: data.abroad,
        slug: data.slug,
        studentDiscountEnabled: false,
        force,
      });
      if (!res.ok) {
        setError(res.error);
        if (res.duplicate) setDupInput(data);
        return;
      }
      setDupInput(null);
      setCompanyId(res.data.companyId);
      setCompanyName(res.data.name);
      setStep(1);
    });
  }

  return (
    <div>
      <h1 className="text-xl font-semibold text-zinc-100">Onboard a company</h1>
      <p className="mt-1 text-sm text-zinc-500">
        Creates the company, its first dispatcher, driver invite codes, and
        Stripe payout onboarding in the mgcj backend. Steps can be skipped and
        revisited.
      </p>

      {/* stepper */}
      <ol className="mt-6 flex gap-2 text-xs">
        {STEPS.map((s, i) => (
          <li
            key={s}
            className={
              "rounded-full px-3 py-1 " +
              (i === step
                ? "bg-accent text-white"
                : i < step
                  ? "bg-zinc-800 text-zinc-300"
                  : "bg-zinc-900 text-zinc-600")
            }
          >
            {i + 1}. {s}
          </li>
        ))}
      </ol>

      {error && (
        <div className="mt-4 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
          <p>{error}</p>
          {dupInput && step === 0 && (
            <button
              type="button"
              disabled={pending}
              onClick={() => submitCompany(dupInput, true)}
              className="mt-2 rounded-md border border-red-800/60 px-3 py-1 text-xs text-red-200 hover:bg-red-900/30 disabled:opacity-50"
            >
              Create anyway
            </button>
          )}
        </div>
      )}

      <div className="mt-6 max-w-lg rounded-xl border border-zinc-800 bg-zinc-900/40 p-6">
        {step === 0 && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              submitCompany(
                {
                  name: String(f.get("name")),
                  slug: String(f.get("slug") || ""),
                  platformFeePercent: Number(f.get("fee")),
                  baseFare: Number(f.get("base")),
                  rate: Number(f.get("rate")),
                  hstNumber: String(f.get("hst") || ""),
                  billingEmail: String(f.get("billingEmail") || ""),
                  billingAddress: String(f.get("billingAddress") || ""),
                  timezone: String(f.get("timezone") || ""),
                  country: country.code,
                  abroad: abroad
                    ? {
                        taxLabel: String(f.get("taxLabel") || ""),
                        taxRatePercent: Number(f.get("taxRate")),
                        vellonRideFee: Number(f.get("vellonRideFee")),
                        courierVellonFee: Number(f.get("courierVellonFee")),
                        courierPriorityFee: Number(f.get("courierPriorityFee")),
                        cancelVellonFee: Number(f.get("cancelVellonFee")),
                      }
                    : undefined,
                },
                false,
              );
            }}
          >
            <div className="space-y-1.5">
              <label className={label}>Company name</label>
              <input
                name="name"
                required
                className={input}
                onChange={(e) => setNamePreview(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <label className={label}>Slug (optional — derived if left blank)</label>
              <input
                name="slug"
                placeholder={slugPreview(namePreview) || "m-g-cab"}
                className={input}
              />
              <p className="text-xs text-zinc-500">
                This is what the mobile build&rsquo;s COMPANY_SLUG resolves
                against, so for a company getting its own app build, choose it —
                the derived default from a legal name is valid but not what you
                would pick. It can be changed later, but only in step with a build.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className={label}>Country</label>
              <select
                name="country"
                value={countryCode}
                onChange={(e) => setCountryCode(e.target.value)}
                className={input}
              >
                {COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code} disabled={isClosed(c.code)}>
                    {c.name} ({c.currency}){isClosed(c.code) && " · closed"}
                  </option>
                ))}
              </select>
              <p className="text-xs text-zinc-500">
                Sets the currency, km or miles, and the Stripe account&rsquo;s country. It cannot
                be changed once the company has a Stripe account or a ride.
              </p>
              {isClosed(countryCode) && (
                <p className="text-xs text-amber-400">
                  {country.name} is closed to new companies. Open it in Configuration, under
                  Countries.
                </p>
              )}
            </div>
            {/* key: a new country clears amounts typed in another currency. */}
            <div key={`fares-${countryCode}`} className="grid grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <label className={label}>Fee %</label>
                <input
                  name="fee"
                  type="number"
                  step="0.1"
                  defaultValue={5}
                  required
                  className={input}
                />
              </div>
              <div className="space-y-1.5">
                <label className={label}>Base fare{abroad && ` (${country.currency})`}</label>
                <input
                  name="base"
                  type="number"
                  step="0.01"
                  defaultValue={abroad ? undefined : 4}
                  required
                  className={input}
                />
              </div>
              <div className="space-y-1.5">
                <label className={label}>Per {unitWord(country.distanceUnit)}{abroad && ` (${country.currency})`}</label>
                <input
                  name="rate"
                  type="number"
                  step="0.01"
                  defaultValue={abroad ? undefined : 2}
                  required
                  className={input}
                />
              </div>
            </div>
            {abroad && (
              <fieldset key={`fees-${countryCode}`} className="space-y-3">
                <legend className={label}>
                  Vellon fees per trip ({country.currency}, before tax)
                </legend>
                <div className="grid grid-cols-2 gap-3">
                  {FLAT_FEES.map((fee) => (
                    <div key={fee.key} className="space-y-1">
                      <span className="block text-xs text-zinc-500">{fee.label}</span>
                      <input
                        name={fee.key}
                        type="number"
                        step="0.01"
                        min="0"
                        max={fee.max}
                        required
                        className={input}
                      />
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label className={label}>Tax label</label>
                    <input
                      name="taxLabel"
                      required
                      maxLength={TAX_LABEL_MAX}
                      placeholder={country.code === "US" ? "SALES TAX" : "VAT"}
                      className={input}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className={label}>Tax rate %</label>
                    <input
                      name="taxRate"
                      type="number"
                      step="0.01"
                      min="0"
                      max="100"
                      required
                      className={input}
                    />
                  </div>
                </div>
                <p className="text-xs text-zinc-500">
                  Nothing is filled in on purpose: the usual amounts are Canadian.
                  The tax is the company&rsquo;s own, printed on passenger receipts.
                </p>
              </fieldset>
            )}
            <div className="space-y-1.5">
              <label className={label}>Time zone</label>
              {/* No preselection on purpose: a default would quietly put an
                  Ontario company on Atlantic time. */}
              <select key={countryCode} name="timezone" required defaultValue="" className={input}>
                <option value="" disabled>
                  Choose where the company operates…
                </option>
                {country.timezones.map((z) => (
                  <option key={z.zone} value={z.zone}>
                    {z.label}
                  </option>
                ))}
              </select>
              <p className="text-xs text-zinc-500">
                Every time the company&rsquo;s apps, dashboard, SMS and receipts
                show is in this zone, and it sets the invoicing month.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className={label}>
                {abroad ? "Tax registration number" : "HST number"} (optional)
              </label>
              <input name="hst" className={input} />
            </div>
            <div className="space-y-1.5">
              <label className={label}>Billing email (optional — can add later)</label>
              <input
                name="billingEmail"
                type="email"
                placeholder="billing@companyname.com"
                className={input}
              />
            </div>
            <div className="space-y-1.5">
              <label className={label}>Billing address (optional — can add later)</label>
              <input name="billingAddress" className={input} />
            </div>
            <button
              type="submit"
              disabled={pending}
              className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {pending ? "Creating…" : "Create company"}
            </button>
          </form>
        )}

        {step === 1 && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              run(async () => {
                const res = await createAdmin(slug, {
                  companyId: companyId!,
                  name: String(f.get("dname")),
                  email: String(f.get("demail")),
                });
                if (!res.ok) return setError(res.error);
                setAdminId(res.data.userId);
                setStep(2);
              });
            }}
          >
            <p className="text-sm text-zinc-500">
              Admin for <span className="text-zinc-300">{companyName}</span> — can
              configure pricing, vehicle classes, and other staff, in addition to
              day-to-day dispatch. Every company needs one; this is a
              vendor-provisioned seat. They sign into the dashboard with this
              email address, via a code we send them.
            </p>
            <div className="space-y-1.5">
              <label className={label}>Admin name</label>
              <input name="dname" required className={input} />
            </div>
            <div className="space-y-1.5">
              <label className={label}>Email</label>
              <input
                name="demail"
                type="email"
                placeholder="owner@company.ca"
                required
                className={input}
              />
            </div>
            <button
              type="submit"
              disabled={pending}
              className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {pending ? "Creating…" : "Create admin"}
            </button>
          </form>
        )}

        {step === 2 && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const res = await createDispatchers(slug, {
                  companyId: companyId!,
                  dispatchers: dispatcherRows.filter(
                    (d) => d.name.trim() && d.email.trim(),
                  ),
                });
                if (!res.ok) return setError(res.error);
                setDispatchersCreated(res.data.created);
                setStep(3);
              });
            }}
          >
            <p className="text-sm text-zinc-500">
              Optionally add dispatchers for {companyName} — day-to-day dispatch
              staff who can't touch pricing/config or other staff. Admins can also
              add these later from the dashboard itself.
            </p>
            <div className="space-y-2">
              {dispatcherRows.map((row, i) => (
                <div key={i} className="flex gap-2">
                  <input
                    placeholder="Name"
                    value={row.name}
                    onChange={(e) =>
                      setDispatcherRows((rows) =>
                        rows.map((r, j) =>
                          j === i ? { ...r, name: e.target.value } : r,
                        ),
                      )
                    }
                    className={input}
                  />
                  <input
                    type="email"
                    placeholder="dispatcher@company.ca"
                    value={row.email}
                    onChange={(e) =>
                      setDispatcherRows((rows) =>
                        rows.map((r, j) =>
                          j === i ? { ...r, email: e.target.value } : r,
                        ),
                      )
                    }
                    className={input}
                  />
                  {dispatcherRows.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setDispatcherRows((rows) => rows.filter((_, j) => j !== i))
                      }
                      className="shrink-0 rounded-md border border-zinc-700 px-3 text-sm text-zinc-400 hover:bg-zinc-800/50"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() =>
                setDispatcherRows((rows) => [...rows, { name: "", email: "" }])
              }
              className="text-xs text-accent hover:text-accent-hover"
            >
              + Add another dispatcher
            </button>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setDispatchersCreated([]);
                  setStep(3);
                }}
                className="rounded-md border border-zinc-700 px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800/50"
              >
                Skip for now
              </button>
              <button
                type="submit"
                disabled={pending}
                className="flex-1 rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {pending ? "Creating…" : "Create dispatchers"}
              </button>
            </div>
          </form>
        )}

        {step === 3 && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const res = await addInvites(slug, {
                  companyId: companyId!,
                  drivers: driverRows.filter((d) => d.phone.trim()),
                  createdBy: adminId,
                });
                if (!res.ok) return setError(res.error);
                setInvites(res.data.invites);
                setStep(4);
              });
            }}
          >
            <p className="text-sm text-zinc-500">
              Add drivers for {companyName}. Each gets a unique code tied to their
              phone; they enter it to register.
            </p>
            <div className="space-y-2">
              {driverRows.map((row, i) => (
                <div key={i} className="flex gap-2">
                  <input
                    placeholder="Name (optional)"
                    value={row.name}
                    onChange={(e) =>
                      setDriverRows((rows) =>
                        rows.map((r, j) =>
                          j === i ? { ...r, name: e.target.value } : r,
                        ),
                      )
                    }
                    className={input}
                  />
                  <input
                    placeholder="+19025551234"
                    value={row.phone}
                    onChange={(e) =>
                      setDriverRows((rows) =>
                        rows.map((r, j) =>
                          j === i ? { ...r, phone: e.target.value } : r,
                        ),
                      )
                    }
                    className={input}
                  />
                  {driverRows.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        setDriverRows((rows) => rows.filter((_, j) => j !== i))
                      }
                      className="shrink-0 rounded-md border border-zinc-700 px-3 text-sm text-zinc-400 hover:bg-zinc-800/50"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() =>
                setDriverRows((rows) => [...rows, { name: "", phone: "" }])
              }
              className="text-xs text-accent hover:text-accent-hover"
            >
              + Add another driver
            </button>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setInvites([]);
                  setStep(4);
                }}
                className="rounded-md border border-zinc-700 px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800/50"
              >
                Skip for now
              </button>
              <button
                type="submit"
                disabled={pending}
                className="flex-1 rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {pending ? "Generating…" : "Generate invite codes"}
              </button>
            </div>
          </form>
        )}

        {step === 4 && (
          <div className="space-y-4">
            {companyId && (
              <DirectAccountPanel
                slug={slug}
                companyId={companyId}
                companyName={companyName}
              />
            )}

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setStep(5)}
                className="w-full rounded-md border border-zinc-700 px-3 py-2 text-sm text-zinc-300 hover:bg-zinc-800/50"
              >
                Finish
              </button>
            </div>
          </div>
        )}

        {step === 5 && (
          <div className="space-y-4">
            <div>
              <p className="text-sm font-medium text-zinc-200">
                ✅ {companyName} onboarded
              </p>
              <p className="mt-1 text-xs text-zinc-500">
                Admin created · {dispatchersCreated.length} dispatcher
                {dispatchersCreated.length === 1 ? "" : "s"} · {invites.length} driver invite
                {invites.length === 1 ? "" : "s"} generated
              </p>
            </div>
            {invites.length > 0 && (
              <div>
                <p className={label}>Driver invite codes</p>
                <div className="mt-2 space-y-2">
                  {invites.map((inv) => (
                    <div
                      key={inv.code}
                      className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm"
                    >
                      <span className="text-zinc-400">
                        {inv.name || inv.phone}
                        {inv.name && (
                          <span className="ml-2 text-zinc-600">{inv.phone}</span>
                        )}
                      </span>
                      <code className="font-mono text-zinc-100">{inv.code}</code>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <button
              onClick={resetWizard}
              className="w-full rounded-md border border-zinc-700 px-3 py-2 text-sm text-zinc-300 hover:bg-zinc-800/50"
            >
              Onboard another
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
