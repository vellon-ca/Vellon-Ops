-- Monthly card (business accounts): Stripe's fee on each statement charge,
-- credited back to the taxi company. Design: mgcj-app
-- .claude/notes/business-accounts-monthly-card-design.md, "Stripe's fee on the
-- monthly charge" (Victor, 2026-12-01).
--
-- A card_monthly ride's booking fee is billed to the company on this document
-- with the other account rides (0011), but the business paid it to the company
-- in one statement charge, and Stripe's fee on that charge came out of the
-- company's money. The booking fee exists to pay Stripe, so the fee is given
-- back here, capped at the statement's booking fees; Vellon keeps the rest.
-- Read from mgcj's ops_statement_card_credits(), by the month the charge
-- SUCCEEDED (a November statement charged Dec 2 is credited in December).
--
-- Not tax: the booking fees' tax was charged to the business and stays as it
-- is; the credit lowers what is payable, after tax. total_due = amount_due +
-- tax_amount - account_card_processing_credit. amount_due keeps its meaning.
-- NULL on every row generated before this migration = no credit.

alter table public.invoices
  add column if not exists account_card_processing_credit numeric(12,2),
  add column if not exists account_card_processing_count  integer;

comment on column public.invoices.account_card_processing_credit is
  'Stripe''s fee on business statements charged by card this period, capped at their booking fees, given back to the company. NOT in amount_due; subtracted in total_due.';
comment on column public.invoices.account_card_processing_count is
  'Business statements charged by card this period (the credit''s count).';
