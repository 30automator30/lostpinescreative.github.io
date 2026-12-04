-- ============================================================
-- Groundwork — sign-up emails (2026-12-04)
--
-- 1) Reply to audit-form leads.
-- The public audit form (groundwork.html) saves a gw_inquiries row and then
-- pings the gw-inquiry-ack edge function, which emails the prospect a fixed
-- "we got it" note and emails the studio the lead. acked_at is the claim, so
-- each row is emailed at most once however often the function is called.
-- Requires 001, 003 and DeSmit 008.
-- ============================================================

alter table public.gw_inquiries add column if not exists acked_at timestamptz;
-- The prospect receipt failed transiently after the studio alert went out:
-- gw_receipt_claim (§7) hands it back for a retry without re-sending the alert.
alter table public.gw_inquiries add column if not exists receipt_retry boolean not null default false;

-- The public form may not set acked_at: claimed rows count toward the daily
-- email cap, so pre-acknowledged rows could switch off replies for everyone.
-- Nor receipt_retry, which would queue a receipt the function never decided on.
-- (Same rule as 003, plus those two.)
drop policy if exists gw_inquiries_public_insert on public.gw_inquiries;
create policy gw_inquiries_public_insert on public.gw_inquiries
  for insert
  to anon, authenticated
  with check (
    status = 'new'
    and kind = 'audit'
    and acked_at is null
    and receipt_retry = false
    and char_length(coalesce(name, ''))          between 1 and 120
    and char_length(coalesce(email, ''))         between 3 and 160
    and email like '%_@_%.__%'
    and char_length(coalesce(business_name, '')) <= 160
    and char_length(coalesce(phone, ''))         <= 40
    and char_length(coalesce(message, ''))       <= 2000
  );

-- The function looks for recent unacknowledged rows and counts the day's sends.
create index if not exists gw_inquiries_unacked_idx on public.gw_inquiries (created_at)
  where acked_at is null;
create index if not exists gw_inquiries_acked_idx on public.gw_inquiries (acked_at)
  where acked_at is not null;

-- 2) A client links only to a CONFIRMED account that holds its owner email now.
-- Unconfirmed sign-ups have a profile too, and a profile's email is only the
-- sign-up address (stale after an email change), so an owner_id taken from
-- dd_profiles could hand the client to the wrong account. Server-side rule: an
-- owner_id pointing at an unconfirmed account, or at one whose current email
-- isn't owner_email, is dropped (DeSmit 008 links it when the right one confirms),
-- and a confirmed account with the owner email links now.
create or replace function public.gw_clients_owner_confirmed()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.owner_id is not null and not exists (
       select 1 from auth.users u where u.id = new.owner_id and u.email_confirmed_at is not null
          and (coalesce(new.owner_email, '') = '' or lower(u.email) = lower(new.owner_email))) then
    new.owner_id := null;
  end if;
  if new.owner_id is null and coalesce(new.owner_email, '') <> '' then
    select u.id into new.owner_id from auth.users u
     where lower(u.email) = lower(new.owner_email) and u.email_confirmed_at is not null
     limit 1;
  end if;
  return new;
end; $$;
revoke all on function public.gw_clients_owner_confirmed() from public, anon, authenticated;

drop trigger if exists gw_clients_owner_confirmed on public.gw_clients;
create trigger gw_clients_owner_confirmed
  before insert or update of owner_id, owner_email on public.gw_clients
  for each row execute function public.gw_clients_owner_confirmed();

-- 3) Claim the next lead to email, with the limits enforced in one step.
-- gw-inquiry-ack calls this once per email it may send. One call at a time
-- (advisory lock), so overlapping calls can't both pass the daily cap or both
-- think an address hasn't had its reply yet. Returns nothing when there is no
-- fresh lead or the day's cap (p_max claims in 24h) is reached; otherwise
-- stamps acked_at on the oldest fresh lead and returns it, with repeat = true
-- when that address already had a claim in the last 24h (no second receipt).
create or replace function public.gw_inquiry_claim(p_max int, p_window_min int default 30)
returns table (id uuid, name text, email text, phone text, business_name text, message text, repeat boolean)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  r public.gw_inquiries%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('gw_inquiry_claim'));
  if (select count(*) from public.gw_inquiries i where i.acked_at >= now() - interval '1 day') >= p_max then
    return;
  end if;
  select * into r from public.gw_inquiries i
   where i.kind = 'audit' and i.acked_at is null
     and i.created_at >= now() - make_interval(mins => p_window_min)
   order by i.created_at
   limit 1;
  if not found then return; end if;
  update public.gw_inquiries i set acked_at = now(), receipt_retry = false where i.id = r.id;
  return query select r.id, r.name, r.email, r.phone, r.business_name, r.message,
    exists (select 1 from public.gw_inquiries i
             where i.id <> r.id and i.acked_at >= now() - interval '1 day'
               and lower(trim(i.email)) = lower(trim(r.email)));
end; $$;
revoke all on function public.gw_inquiry_claim(int, int) from public, anon, authenticated;
grant execute on function public.gw_inquiry_claim(int, int) to service_role;

-- 4) Don't depend on the next visitor: every 15 minutes the database calls
-- gw-inquiry-ack itself, so a lead whose studio alert failed (Resend down, a
-- dropped browser request) is retried for up to 24 hours (the function's window).
-- Leads saved before this feature existed are marked handled once, so they
-- don't get a late receipt. Requires pg_cron and pg_net; skipped without them.
update public.gw_inquiries set acked_at = created_at
 where acked_at is null and created_at < timestamptz '2026-12-04 21:04:35+00';

do $$
begin
  if to_regclass('cron.job') is null or to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    raise notice 'pg_cron / pg_net not enabled: gw-inquiry-ack sweep not scheduled';
    return;
  end if;
  -- Scheduling by name replaces an existing job of the same name.
  perform cron.schedule('gw-inquiry-ack-sweep', '*/15 * * * *', $job$
    select net.http_post(
      url := 'https://ekogelnbhggyrychfrta.supabase.co/functions/v1/gw-inquiry-ack',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Origin', 'https://lostpinescreative.com'))
  $job$);
end;
$$;

-- 5) Who holds this email in Auth? gw-invite asks this rather than dd_profiles,
-- whose email is only the sign-up address and goes stale after an email change.
create or replace function public.gw_auth_user_by_email(p_email text)
returns table (id uuid, confirmed boolean)
language sql stable security definer set search_path = '' as $$
  select u.id, u.email_confirmed_at is not null
    from auth.users u
   where lower(u.email) = lower(trim(p_email))
   limit 1;
$$;
revoke all on function public.gw_auth_user_by_email(text) from public, anon, authenticated;
grant execute on function public.gw_auth_user_by_email(text) to service_role;

-- 6) gw-invite replaces an unconfirmed account with a fresh invite. The checks
-- and the delete are one statement: if they confirm first (DeSmit 008 then links
-- their clients), the row no longer matches and nothing is deleted, so accepting
-- a link can never cascade-delete their clients. Returns the id if deleted.
create or replace function public.gw_delete_unconfirmed_user(p_id uuid)
returns uuid language sql security definer set search_path = '' as $$
  delete from auth.users u
   where u.id = p_id and u.email_confirmed_at is null
     and not exists (select 1 from public.gw_clients c where c.owner_id = u.id)
     and not exists (select 1 from public.dd_projects p where p.customer_id = u.id)
  returning u.id;
$$;
revoke all on function public.gw_delete_unconfirmed_user(uuid) from public, anon, authenticated;
grant execute on function public.gw_delete_unconfirmed_user(uuid) to service_role;

-- 7) Claim one prospect receipt to retry (set by gw-inquiry-ack when the receipt
-- failed transiently). Only rows the function itself claimed in the last 24h;
-- clears the flag, and the function sets it again if the retry fails too.
create or replace function public.gw_receipt_claim()
returns table (id uuid, email text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  r public.gw_inquiries%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('gw_inquiry_claim'));
  select * into r from public.gw_inquiries i
   where i.receipt_retry and i.acked_at >= now() - interval '1 day'
   order by i.acked_at
   limit 1;
  if not found then return; end if;
  update public.gw_inquiries i set receipt_retry = false where i.id = r.id;
  return query select r.id, r.email;
end; $$;
revoke all on function public.gw_receipt_claim() from public, anon, authenticated;
grant execute on function public.gw_receipt_claim() to service_role;
