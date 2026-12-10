-- 0014: إشعارات الجوال (FCM) — تسجيل أجهزة المستخدمين وإرسال كل إشعار جديد عبر دالة push-send
create or replace function public.register_device_token(p_token text, p_platform text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or coalesce(p_token,'') = '' then return; end if;
  insert into device_tokens(user_id, token, platform)
  values (auth.uid(), p_token, case when p_platform = 'ios' then 'ios' else 'android' end)
  on conflict (token) do update set user_id = excluded.user_id, platform = excluded.platform, created_at = now();
end $$;

create or replace function public.unregister_device_token(p_token text)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from device_tokens where token = p_token and user_id = auth.uid();
end $$;

revoke all on function public.register_device_token(text,text) from public, anon;
revoke all on function public.unregister_device_token(text) from public, anon;
grant execute on function public.register_device_token(text,text) to authenticated;
grant execute on function public.unregister_device_token(text) to authenticated;

insert into public.ops_keys(name, value)
select 'push', encode(gen_random_bytes(24), 'hex')
where not exists (select 1 from public.ops_keys where name = 'push');

create or replace function public.push_on_notification()
returns trigger language plpgsql security definer set search_path = public, extensions as $$
declare k text;
begin
  select value into k from public.ops_keys where name = 'push';
  if k is null or not exists (select 1 from device_tokens where user_id = new.user_id) then
    return new;
  end if;
  perform net.http_post(
    url := 'https://kzeawenrpvkfmeslxylz.supabase.co/functions/v1/push-send',
    headers := jsonb_build_object('Content-Type','application/json','x-push-key',k),
    body := jsonb_build_object('id', new.id)
  );
  return new;
exception when others then
  return new;
end $$;

drop trigger if exists trg_push_on_notification on public.notifications;
create trigger trg_push_on_notification after insert on public.notifications
for each row execute function public.push_on_notification();
