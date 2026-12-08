"use client";

import { useEffect, useState, useTransition } from "react";
import {
  getCompanyForEdit,
  updateCompany,
  type CompanyDetail,
} from "@/app/(app)/[slug]/onboarding/actions";
import {
  statementLinePreview,
  validateSuffix,
  SUFFIX_MAX,
  taxLinePreview,
  validateTaxLabel,
  TAX_LABEL_MAX,
  COMPANY_TIMEZONES,
} from "@/lib/companyIdentity";

const input =
  "w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-accent";
const label = "block text-sm font-medium text-zinc-400";

export function EditCompanyModal({
  slug,
  companyId,
  onClose,
  onSaved,
}: {
  slug: string;
  companyId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [company, setCompany] = useState<CompanyDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Held in state only so the statement-line preview can update as it is typed.
  // Stripe TRUNCATES an over-long suffix silently and returns a healthy charge,
  // so seeing the composed line is the only feedback that exists.
  const [suffix, setSuffix] = useState("");
  // Same reason as the suffix: the label and the rate are two fields that have
  // to agree with each other, and nothing downstream can check that they do —
  // 'GST' beside 14% satisfies every constraint and prints a wrong receipt. The
  // preview is the only place the pair is visible as one line.
  const [taxLabel, setTaxLabel] = useState("HST");
  const [taxRate, setTaxRate] = useState(0);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    let cancelled = false;
    getCompanyForEdit(slug, companyId).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setCompany(res.data);
        setSuffix(res.data.statementDescriptorSuffix ?? "");
        setTaxLabel(res.data.taxLabel);
        setTaxRate(res.data.taxRatePercent);
      } else setError(res.error);
    });
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  function submit(f: FormData) {
    setError(null);
    startTransition(async () => {
      const res = await updateCompany(slug, {
        companyId,
        name: String(f.get("name")),
        platformFeePercent: Number(f.get("fee")),
        baseFare: Number(f.get("base")),
        ratePerKm: Number(f.get("rate")),
        hstNumber: String(f.get("hst") || ""),
        billingEmail: String(f.get("billingEmail") || ""),
        billingAddress: String(f.get("billingAddress") || ""),
        slug: String(f.get("slug") || ""),
        statementDescriptorSuffix: suffix,
        taxRatePercent: Number(f.get("taxRate")),
        taxLabel,
        timezone: String(f.get("timezone") || ""),
        courierVellonFee: Number(f.get("courierFee")),
        courierPriorityFee: Number(f.get("priorityFee")),
        cancelVellonFee: Number(f.get("cancelFee")),
      });
      if (!res.ok) return setError(res.error);
      onSaved();
    });
  }

  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-6 shadow-xl">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">
            Edit {company?.name ?? "company"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300"
          >
            ✕
          </button>
        </div>

        {error && (
          <p className="mt-3 rounded-md border border-red-900/50 bg-red-950/40 px-3 py-2 text-sm text-red-300">
            {error}
          </p>
        )}

        {!company && !error && (
          <p className="mt-4 text-sm text-zinc-500">Loading…</p>
        )}

        {company && (
          <form
            className="mt-4 space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              submit(new FormData(e.currentTarget));
            }}
          >
            <div className="space-y-1.5">
              <label className={label}>Company name</label>
              <input name="name" required defaultValue={company.name} className={input} />
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <label className={label}>Fee %</label>
                <input
                  name="fee"
                  type="number"
                  step="0.1"
                  required
                  defaultValue={company.platformFeePercent}
                  className={input}
                />
              </div>
              <div className="space-y-1.5">
                <label className={label}>Base fare</label>
                <input
                  name="base"
                  type="number"
                  step="0.01"
                  required
                  defaultValue={company.baseFare}
                  className={input}
                />
              </div>
              <div className="space-y-1.5">
                <label className={label}>Per km</label>
                <input
                  name="rate"
                  type="number"
                  step="0.01"
                  required
                  defaultValue={company.ratePerKm}
                  className={input}
                />
              </div>
            </div>
            <fieldset className="space-y-1.5">
              <legend className={label}>Vellon fees ($, before tax)</legend>
              <div className="grid grid-cols-3 gap-3">
                <div className="space-y-1">
                  <span className="block text-xs text-zinc-500">Courier fee</span>
                  <input
                    name="courierFee"
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    required
                    defaultValue={company.courierVellonFee}
                    className={input}
                  />
                </div>
                <div className="space-y-1">
                  <span className="block text-xs text-zinc-500">Priority fee</span>
                  <input
                    name="priorityFee"
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    required
                    defaultValue={company.courierPriorityFee}
                    className={input}
                  />
                </div>
                <div className="space-y-1">
                  <span className="block text-xs text-zinc-500">Cancellation fee</span>
                  <input
                    name="cancelFee"
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    required
                    defaultValue={company.cancelVellonFee}
                    className={input}
                  />
                </div>
              </div>
              <p className="text-xs text-zinc-600">
                Courier and Priority fees apply to deliveries booked from now on; the cancellation
                fee to fees charged from now on. Booked trips keep their price.
              </p>
            </fieldset>
            <div className="space-y-1.5">
              <label className={label}>Time zone</label>
              <select
                name="timezone"
                required
                defaultValue={company.timezone}
                className={input}
              >
                {COMPANY_TIMEZONES.map((z) => (
                  <option key={z.zone} value={z.zone}>
                    {z.label}
                  </option>
                ))}
              </select>
              <p className="text-xs text-zinc-500">
                Moves every time this company&rsquo;s apps, dashboard, SMS and
                receipts show, and which month a ride is invoiced in. Change it
                only between invoice runs.
              </p>
            </div>
            <div className="space-y-1.5">
              <label className={label}>HST number (optional)</label>
              <input name="hst" defaultValue={company.hstNumber ?? ""} className={input} />
            </div>
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className={label}>Tax label</label>
                  <input
                    name="taxLabel"
                    value={taxLabel}
                    maxLength={TAX_LABEL_MAX}
                    onChange={(e) => setTaxLabel(e.target.value.toUpperCase())}
                    placeholder="HST"
                    className={input}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className={label}>Tax rate %</label>
                  <input
                    name="taxRate"
                    type="number"
                    step="0.01"
                    required
                    value={taxRate}
                    onChange={(e) => setTaxRate(Number(e.target.value))}
                    className={input}
                  />
                </div>
              </div>
              {validateTaxLabel(taxLabel) && (
                <p className="text-xs text-amber-500">{validateTaxLabel(taxLabel)}</p>
              )}
              <p className="text-xs text-zinc-500">
                Receipt reads{" "}
                <span className="font-mono text-zinc-300">
                  {taxLinePreview(taxLabel, taxRate)}
                </span>
                . HST in NS/NB/NL/PEI/ON, GST in AB and the territories, and a
                combined form like GST + PST elsewhere — whether a provincial tax
                applies to taxi fares at all is a per-province judgement.
              </p>
              <p className="text-xs text-zinc-500">
                Nova Scotia is 14% (since 1 Apr 2025). The rate is frozen onto
                each ride at completion, so a change here only affects rides
                completed after it — receipts already issued stay as they were.
                {!company.hstNumber && (
                  <>
                    {" "}
                    <span className="text-amber-500">
                      No HST number set, so receipts print no tax line at all and
                      this rate is unused.
                    </span>
                  </>
                )}
              </p>
            </div>

            <div className="space-y-1.5">
              <label className={label}>Card statement suffix</label>
              <input
                name="statementSuffix"
                value={suffix}
                maxLength={SUFFIX_MAX}
                onChange={(e) => setSuffix(e.target.value.toUpperCase())}
                placeholder="M&G CAB"
                className={input}
              />
              <p className="text-xs text-zinc-500">
                Passenger&rsquo;s bank statement reads{" "}
                <span className="font-mono text-zinc-300">
                  {statementLinePreview(suffix)}
                </span>
                {suffix.trim() === "" && " — the bare platform descriptor, which is what makes a charge unrecognisable."}
              </p>
              {validateSuffix(suffix) && (
                <p className="text-xs text-amber-500">{validateSuffix(suffix)}</p>
              )}
              <p className="text-xs text-zinc-500">
                {SUFFIX_MAX - suffix.trim().length} characters left. Stripe does
                not reject an over-long suffix, it truncates it silently.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className={label}>Slug</label>
              <input name="slug" required defaultValue={company.slug} className={input} />
              <p className="text-xs text-amber-500">
                Changing this breaks every installed app build that carries the old
                one: new passengers register with no company and book rides
                dispatch cannot see. Only rename in step with a build.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className={label}>Billing email (optional)</label>
              <input
                name="billingEmail"
                type="email"
                defaultValue={company.billingEmail ?? ""}
                className={input}
              />
            </div>
            <div className="space-y-1.5">
              <label className={label}>Billing address (optional)</label>
              <input
                name="billingAddress"
                defaultValue={company.billingAddress ?? ""}
                className={input}
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 rounded-md border border-zinc-700 px-3 py-2 text-sm text-zinc-300 hover:bg-zinc-800/50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pending}
                className="flex-1 rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {pending ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
