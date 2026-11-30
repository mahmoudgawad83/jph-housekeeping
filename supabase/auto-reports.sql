-- Optional: switch AUTOMATIC daily (19:00) and weekly (Monday) e-mails back on.
-- Today reports are sent by hand from Admin › Reports › Generate.
alter table public.settings add column if not exists auto_reports boolean not null default false;
update public.settings set auto_reports = true where id = 1;   -- use false to switch off again
