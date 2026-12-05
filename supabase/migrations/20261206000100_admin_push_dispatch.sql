-- Trigger server-side Web Push for each durable admin notification.
create or replace function public.dulonbet_get_push_config()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, vault
as $$
declare
  v_public text;
  v_private text;
  v_internal text;
begin
  if current_setting('request.jwt.claim.role', true) <> 'service_role' then
    raise exception 'Service role required';
  end if;
  select decrypted_secret into v_public from vault.decrypted_secrets
    where name = 'dulonbet_vapid_public_key' limit 1;
  select decrypted_secret into v_private from vault.decrypted_secrets
    where name = 'dulonbet_vapid_private_key' limit 1;
  select decrypted_secret into v_internal from vault.decrypted_secrets
    where name = 'dulonbet_push_internal_secret' limit 1;
  if v_public is null or v_private is null or v_internal is null then
    raise exception 'Push configuration incomplete';
  end if;
  return jsonb_build_object(
    'vapid_public_key', v_public,
    'vapid_private_key', v_private,
    'internal_secret', v_internal
  );
end;
$$;
revoke all on function public.dulonbet_get_push_config() from public, anon, authenticated;
grant execute on function public.dulonbet_get_push_config() to service_role;

create or replace function public.dulonbet_dispatch_admin_push()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, vault, net
as $$
declare
  v_secret text;
  v_url text := 'https://abagofwqjostilsilafk.supabase.co/functions/v1/dulonbet-push-send';
  v_target text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets
    where name = 'dulonbet_push_internal_secret' limit 1;
  if v_secret is null then
    raise warning 'DulonBet push secret missing; push skipped';
    return new;
  end if;
  v_target := case when new.notification_type = 'affiliate_application'
    then '/admin-affiliation.html' else '/#admin' end;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object(
      'title', 'DulonBet — ' || new.title,
      'body', new.message,
      'url', v_target,
      'tag', 'dulonbet-notification-' || new.id
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dulonbet-push-secret', v_secret
    ),
    timeout_milliseconds := 5000
  );
  return new;
end;
$$;
drop trigger if exists dulonbet_dispatch_admin_push_after_insert
  on public.dulonbet_admin_notifications;
create trigger dulonbet_dispatch_admin_push_after_insert
after insert on public.dulonbet_admin_notifications
for each row execute function public.dulonbet_dispatch_admin_push();
