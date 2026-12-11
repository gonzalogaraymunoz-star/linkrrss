-- LINK RRSS - entrada de webhooks de Zernio sin lista blanca.
--
-- Que cambia:
--   1. Se quita la lista blanca fija de las dos cuentas de LAMA
--      ('6abebbe6d9f72fd725652227', '6abeb97540b0c98ee1ab0b8e') y el perfil fijo
--      '6abeb8973fabbfa5f131db47' que estaban dentro de la funcion. Desde ahora
--      entra cualquier cuenta o perfil dado de alta en link_rrss_sources.
--   2. Cuando el evento es valido pero la cuenta no esta dada de alta, no se
--      descarta en silencio: se guarda en link_rrss_webhook_private.discarded_events
--      con el motivo, y se responde 202 para que Zernio no reintente en bucle.
--   3. Se mantiene igual todo lo que ya funcionaba: HMAC sobre el cuerpo crudo con
--      el secreto de Vault, deduplicacion por event_id, solo message.received,
--      guardia para registros de prueba y los triggers que se saltan la
--      inteligencia cuando el evento viene del webhook.
--
-- Base: 20261128222225_link_rrss_zernio_webhook_ingest.sql (rama
-- backup/lama-zernio-webhook-production). Esta migracion es incremental.

create table if not exists link_rrss_webhook_private.discarded_events (
  event_id text,
  event_type text,
  external_account text,
  external_profile text,
  reason text not null,
  payload jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  unique (event_id)
);
revoke all on link_rrss_webhook_private.discarded_events from public, anon, authenticated;
comment on table link_rrss_webhook_private.discarded_events is
  'Eventos de Zernio con firma valida que no se pudieron guardar porque la cuenta no estaba dada de alta en link_rrss_sources. El payload guarda solo identificadores, nunca el texto del mensaje.';

create index if not exists link_rrss_discarded_events_received_idx
  on link_rrss_webhook_private.discarded_events (received_at desc);

create or replace function public.link_rrss_receive_zernio_webhook_v1(p_body text, p_signature text)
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
  external_profile text;
  external_conversation text;
  external_message text;
  local_account uuid;
  local_conversation uuid;
  local_message uuid;
  happened_at timestamptz;
  preview text;
  unread integer;
  test_record boolean;
  discard_reason text;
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
    if event_type is distinct from 'message.received' then
      insert into link_rrss_webhook_private.events(event_id,event_type) values(event_id,event_type) on conflict do nothing;
      return 204;
    end if;
    external_account := coalesce(event#>>'{account,accountId}',event#>>'{account,id}');
    external_profile := coalesce(event#>>'{profile,profileId}',event#>>'{profile,id}',event#>>'{account,profileId}');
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

  -- Deduplicacion: el primer intento crea la fila del evento, los reintentos de
  -- Zernio salen aqui con 204 sin volver a escribir nada.
  insert into link_rrss_webhook_private.events(event_id,event_type) values(event_id,event_type) on conflict do nothing;
  if not found then return 204; end if;

  -- Cualquier cuenta registrada entra. Si el mismo id externo existe en varias
  -- fuentes, gana la que coincide con el perfil que trae el evento.
  select a.id into local_account
    from public.link_rrss_accounts a
    join public.link_rrss_sources s on s.id=a.source_id
   where a.external_account_id=external_account
     and s.provider='zernio'
     and (message->>'platform' is null or a.platform=message->>'platform')
   order by (s.external_profile_id = external_profile) desc nulls last, a.created_at
   limit 1;

  if local_account is null then
    discard_reason := case
      when external_account is null then 'evento_sin_cuenta'
      when exists (select 1 from public.link_rrss_sources s
                    where s.provider='zernio' and s.external_profile_id=external_profile)
        then 'cuenta_no_registrada_en_la_fuente'
      else 'cuenta_no_dada_de_alta'
    end;
    insert into link_rrss_webhook_private.discarded_events(event_id,event_type,external_account,external_profile,reason,payload)
    values (event_id,event_type,external_account,external_profile,discard_reason,
      jsonb_build_object(
        'platform',message->>'platform',
        'conversation_id',external_conversation,
        'message_id',external_message,
        'sent_at',message->>'sentAt'
      ))
    on conflict (event_id) do nothing;
    return 202;
  end if;

  update link_rrss_webhook_private.events as e set account_id=local_account
    where e.event_id=(event->>'id');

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

-- Diagnostico: eventos descartados de los ultimos 7 dias.
-- select reason, count(*) from link_rrss_webhook_private.discarded_events
--  where received_at > now() - interval '7 days' group by 1 order by 2 desc;
