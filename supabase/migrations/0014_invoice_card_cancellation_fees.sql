-- Charged cancellation / no-show fees on the monthly document (mgcj courier
-- slice 10b, Victor 2026-12-08). Vellon's flat fee on a charged cancellation
-- is taken by Stripe with the cancellation charge (card only), like the card
-- fee: stated, with its GST/HST so the company can claim the input tax
-- credit, and never payable. Bucketed by the company's month of the
-- cancellation (mgcj ops_fee_breakdown). Demo rides are never on it.
-- NULL = none (and every row generated before this migration).

alter table public.invoices
  add column if not exists card_cancel_fee_total numeric(12,2),
  add column if not exists card_cancel_fee_tax   numeric(12,2),
  add column if not exists card_cancel_count     integer;

comment on column public.invoices.card_cancel_fee_total is
  'Vellon''s flat fee on charged cancellations / no-shows this period, pre-tax, already collected '
  'through Stripe. NOT part of amount_due or total_due.';
comment on column public.invoices.card_cancel_fee_tax is
  'GST/HST on card_cancel_fee_total, already collected (rides.application_fee_tax_cents).';
