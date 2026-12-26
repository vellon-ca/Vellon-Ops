-- Corrections on the monthly invoice (mgcj 20261226020000, the tab). From the
-- tab's first month the payable part of an invoice is read from its lines, and a
-- correction Vellon made is one of them: its own line on the document, signed.
-- NULL = none (and every row generated before this migration).

alter table public.invoices
  add column if not exists correction_total numeric(12,2),
  add column if not exists correction_count integer;

comment on column public.invoices.correction_total is
  'Corrections made on the tab this period, signed, PRE-TAX. INCLUDED in amount_due; '
  'their tax is in tax_amount.';
