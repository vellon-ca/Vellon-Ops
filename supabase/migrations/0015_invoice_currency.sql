-- The currency an invoice is in, copied from the spoke's rides when the draft
-- is generated (mgcj 20261224010000). Every existing row is Canadian.
--
-- Apply BEFORE deploying the vellon-ops that reads it. The hub is shared by
-- local, preview and production. The default is for the code deployed today,
-- which does not name the column; the new code always writes it.

alter table public.invoices
  add column if not exists currency text not null default 'CAD';

alter table public.invoices drop constraint if exists invoices_currency_format;
alter table public.invoices add constraint invoices_currency_format
  check (currency ~ '^[A-Z]{3}$');

comment on column public.invoices.currency is
  'ISO 4217. Every amount on the row is in it. Never sum across currencies.';
