-- The card processing credit (0012) is taken off BEFORE tax (Victor, 2026-12-01):
-- no GST/HST is charged on booking-fee money that went to Stripe. Comments only;
-- no invoice with a credit had been generated when this changed.
--
-- account_card_processing_credit now holds the credit's PRE-TAX part, already
-- subtracted from amount_due (so the revenue rollup counts only what Vellon
-- keeps); the GST/HST inside it is already off tax_amount (mgcj
-- ops_statement_card_credits.credit_tax_total). total_due = amount_due + tax_amount.

comment on column public.invoices.account_card_processing_credit is
  'Stripe''s fee on business statements charged by card this period, capped at their booking fees, given back to the company. PRE-TAX part: already subtracted from amount_due; the GST/HST in it is already off tax_amount.';
