
create schema if not exists link_rrss_webhook_private;
revoke all on schema link_rrss_webhook_private from public, anon, authenticated;
create table link_rrss_webhook_private.events (
  event_id text primary key, event_type text not null,
  received_at timestamptz not null default now(),
  account_id uuid, conversation_id uuid, message_id uuid
);
revoke all on link_rrss_webhook_private.events from public, anon, authenticated;
do $migration$
declare
  routine regprocedure;
  definition text;
begin
  foreach routine in array array[
    'public.link_rrss_conversation_intelligence_trigger()'::regprocedure,
    'public.link_rrss_message_intelligence_trigger()'::regprocedure
  ] loop
    definition := pg_get_functiondef(routine);
    if strpos(definition, 'begin' || chr(10)) = 0 then
      raise exception 'Unexpected trigger function format';
    end if;
    execute regexp_replace(definition, 'begin' || chr(10),
      'begin' || chr(10) ||
      '  if current_setting(''linkrrss.zernio_webhook_ingest'', true) = ''on'' then return new; end if;' || chr(10));
  end loop;
  if not exists (select 1 from vault.secrets where name='link_rrss_zernio_webhook_signing_v1') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'link_rrss_zernio_webhook_signing_v1');
  end if;
end
$migration$;
create function public.link_rrss_receive_zernio_webhook_v1(p_body text,p_signature text)
returns integer
language plpgsql security definer
set search_path = pg_catalog
set statement_timeout = '3s'
as $function$
declare
  signing_secret text;
  expected bytea;
  comparison_key bytea;
  event jsonb;
  event_id text;
  event_type text;
  message jsonb;
  conversation jsonb;
  sender jsonb;
  external_account text;
  external_conversation text;
  external_message text;
  local_account uuid;
  local_conversation uuid;
  local_message uuid;
  happened_at timestamptz;
  preview text;
  unread integer;
  test_record boolean;
begin
  if p_signature is null or p_signature !~ '^[0-9a-f]{64}$' then return 401; end if;
  if p_body is null or octet_length(p_body)>1048576 then return 413; end if;
  select decrypted_secret into signing_secret from vault.decrypted_secrets where name='link_rrss_zernio_webhook_signing_v1';
  if signing_secret is null then return 503; end if;
  expected := extensions.hmac(convert_to(p_body,'UTF8'),convert_to(signing_secret,'UTF8'),'sha256');
  comparison_key := extensions.gen_random_bytes(32);
  if extensions.hmac(expected,comparison_key,'sha256') <> extensions.hmac(decode(p_signature,'hex'),comparison_key,'sha256') then return 401; end if;
  begin
    event := p_body::jsonb;
    event_id := nullif(event->>'id','');
    event_type := event->>'event';
    if event_id is null or length(event_id)>128 then return 400; end if;
    if event_type = 'webhook.test' then
      insert into link_rrss_webhook_private.events(event_id,event_type) values(event_id,event_type) on conflict do nothing;
      return 204;
    end if;
    if event_type is distinct from 'message.received' then return 204; end if;
    external_account := coalesce(event#>>'{account,accountId}',event#>>'{account,id}');
    if external_account is null or external_account not in ('6abebbe6d9f72fd725652227','6abeb97540b0c98ee1ab0b8e') then return 204; end if;
    message := event->'message';
    conversation := event->'conversation';
    sender := coalesce(message->'sender','{}'::jsonb);
    external_conversation := nullif(message->>'conversationId','');
    external_message := nullif(message->>'id','');
    happened_at := (message->>'sentAt')::timestamptz;
    if external_conversation is null or external_message is null or happened_at is null
      or message->>'direction' is distinct from 'incoming' then return 400; end if;
    test_record := coalesce(event->'test'='true'::jsonb,false);
    if test_record and (external_conversation not like 'linkrrss-test-%' or external_message not like 'linkrrss-test-%') then return 204; end if;
    unread := case when test_record then 0 else greatest(0,coalesce((conversation->>'unreadCount')::integer,case when message->>'isRead'='true' then 0 else 1 end)) end;
  exception when data_exception then
    return 400;
  end;
  select a.id into local_account from public.link_rrss_accounts a
    join public.link_rrss_sources s on s.id=a.source_id
    where a.external_account_id=external_account and s.external_profile_id='6abeb8973fabbfa5f131db47'
      and s.provider='zernio' and a.platform=message->>'platform';
  if local_account is null then return 503; end if;
  insert into link_rrss_webhook_private.events(event_id,event_type,account_id) values(event_id,event_type,local_account) on conflict do nothing;
  if not found then return 204; end if;
  perform set_config('linkrrss.zernio_webhook_ingest','on',true);
  preview := message->>'text';
  insert into public.link_rrss_conversations as c
    (account_id,external_conversation_id,participant_id,participant_name,participant_username,participant_picture,status,unread_count,last_message,last_message_at)
  values (local_account,external_conversation,coalesce(conversation->>'participantId',sender->>'id'),
    coalesce(conversation->>'participantName',sender->>'name'),coalesce(conversation->>'participantUsername',sender->>'username'),
    coalesce(conversation->>'participantPicture',sender->>'picture'),coalesce(conversation->>'status','active'),unread,preview,happened_at)
  on conflict(account_id,external_conversation_id) do update set
    last_message=case when c.last_message_at is null or c.last_message_at<=excluded.last_message_at then excluded.last_message else c.last_message end,
    unread_count=case when c.last_message_at is null or c.last_message_at<excluded.last_message_at then excluded.unread_count else c.unread_count end,
    last_message_at=greatest(c.last_message_at,excluded.last_message_at),
    last_seen_at=now(),updated_at=now()
  returning id into local_conversation;
  insert into public.link_rrss_messages
    (conversation_id,external_message_id,direction,sender_id,sender_name,message,attachments,platform_created_at,raw)
  values (local_conversation,external_message,'incoming',sender->>'id',sender->>'name',preview,
    case when jsonb_typeof(message->'attachments')='array' then message->'attachments' else '[]'::jsonb end,
    happened_at,jsonb_build_object('ingest_source','zernio_webhook','test',test_record))
  on conflict(conversation_id,external_message_id) do nothing returning id into local_message;
  update link_rrss_webhook_private.events as e set conversation_id=local_conversation,message_id=local_message
    where e.event_id=(event->>'id');
  return 204;
end
$function$;
revoke all on function public.link_rrss_receive_zernio_webhook_v1(text,text) from public, anon, authenticated;
grant execute on function public.link_rrss_receive_zernio_webhook_v1(text,text) to service_role;
