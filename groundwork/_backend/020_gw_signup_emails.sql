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

-- The public form may not set acked_at: claimed rows count toward the daily
-- email cap, so pre-acknowledged rows could switch off replies for everyone.
-- (Same rule as 003, plus acked_at is null.)
drop policy if exists gw_inquiries_public_insert on public.gw_inquiries;
create policy gw_inquiries_public_insert on public.gw_inquiries
  for insert
  to anon, authenticated
  with check (
    status = 'new'
    and kind = 'audit'
    and acked_at is null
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

-- 2) A client links only to a CONFIRMED account.
-- The admin "New client" form fills owner_id from dd_profiles, and unconfirmed
-- sign-ups have a profile too, so someone who signed up first with a client's
-- address (never confirming it) would be handed the client. Server-side rule:
-- an owner_id pointing at an unconfirmed account is dropped (DeSmit 008 links
-- it when they confirm), and a confirmed account with the owner email links now.
create or replace function public.gw_clients_owner_confirmed()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.owner_id is not null and not exists (
       select 1 from auth.users u where u.id = new.owner_id and u.email_confirmed_at is not null) then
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
