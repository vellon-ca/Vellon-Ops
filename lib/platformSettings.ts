import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";

export type PlatformSettings = {
  legalName: string | null;
  businessNumber: string | null;
  hstNumber: string | null;
  mailingAddress: string | null;
  paymentInstructions: string | null;
};

/** No sign-in check: for the automatic invoices. The screens go through getPlatformSettings(). */
export async function readPlatformSettings(): Promise<
  { ok: true; data: PlatformSettings } | { ok: false; error: string }
> {
  const { data, error } = await supabaseAdmin
    .from("platform_settings")
    .select("legal_name, business_number, hst_number, mailing_address, payment_instructions")
    .eq("id", 1)
    .maybeSingle();
  if (error) return { ok: false, error: error.message };

  return {
    ok: true,
    data: {
      legalName: data?.legal_name ?? null,
      businessNumber: data?.business_number ?? null,
      hstNumber: data?.hst_number ?? null,
      mailingAddress: data?.mailing_address ?? null,
      paymentInstructions: data?.payment_instructions ?? null,
    },
  };
}
