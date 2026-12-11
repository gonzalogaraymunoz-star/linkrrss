# LINK RRSS - ruta de salida de eventos (diseno, no implementado)

## El hueco

Hoy LINK RRSS solo tiene entrada: Zernio avisa por webhook firmado, LINK RRSS guarda, y nada mas. Nada avisa a otro sistema cuando llega un mensaje. La unica forma de leer es preguntarle al servidor MCP `link-rrss-mcp`, que es consulta a demanda.

Para cerrar el flujo hace falta que LINK RRSS **empuje** un aviso cuando llega algo.

## Opcion A (recomendada): bandeja de salida + pg_cron + pg_net

Las dos extensiones ya estan instaladas en LINK CONTROL CENTRAL (`pg_cron 1.6.4`, `pg_net 0.20.4`). No hay costo extra ni servicio nuevo.

### Piezas

1. Tabla `link_rrss_outbound_events` (nueva, en el esquema privado `link_rrss_webhook_private`):

```sql
create table link_rrss_webhook_private.outbound_events (
  id uuid primary key default extensions.gen_random_uuid(),
  business_id uuid not null,
  event_type text not null,              -- 'message.received', 'conversation.created', ...
  dedupe_key text not null,              -- ej. 'message.received:' || message_id
  payload jsonb not null,
  status text not null default 'pending',-- pending | delivering | delivered | failed
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (dedupe_key)
);
```

2. Tabla `link_rrss_webhook_subscribers`: `id, business_id, url, vault_secret_id, event_types text[], active, created_at`. Un secreto HMAC por suscriptor, guardado en Vault con `link_rrss_store_secret` (ya existe), igual que las llaves de Zernio.

3. Encolar: al final de la funcion que guarda un mensaje (webhook o sincronizacion), un `insert ... on conflict (dedupe_key) do nothing`. No se encola nada si no hay suscriptor activo para ese negocio.

4. Despachar: `pg_cron` cada minuto llama a `link_rrss_dispatch_outbound_v1()`, que toma hasta 50 filas `pending` con `next_attempt_at <= now()`, hace `net.http_post` a cada suscriptor con firma HMAC y marca el resultado.

```sql
-- forma del envio
select net.http_post(
  url     := sub.url,
  headers := jsonb_build_object(
    'Content-Type','application/json',
    'x-linkrrss-event-id', ev.id::text,
    'x-linkrrss-event-type', ev.event_type,
    'x-linkrrss-timestamp', extract(epoch from now())::bigint::text,
    'x-linkrrss-signature', encode(extensions.hmac(
        convert_to(extract(epoch from now())::bigint::text || '.' || ev.payload::text,'UTF8'),
        convert_to(secret,'UTF8'),'sha256'),'hex')),
  body    := ev.payload,
  timeout_milliseconds := 5000
);
```

`net.http_post` es asincrono: la respuesta se lee de `net._http_response` en la siguiente vuelta del despachador, y ahi se decide si fue 2xx.

5. Reintentos: 1 min, 5 min, 30 min, 2 h, 6 h, 24 h; despues `failed` (queda en la tabla para reintento manual). Mismo espiritu que el HMAC de entrada, para que el sistema sea simetrico y facil de razonar.

6. Deduplicacion en el receptor por `x-linkrrss-event-id`. El emisor tambien deduplica (`dedupe_key`), asi que un reintento nunca crea dos avisos.

### Lo que hace falta del lado del receptor

- Una URL HTTPS publica que acepte POST.
- El secreto compartido (se entrega por enlace seguro, no por chat) para verificar `x-linkrrss-signature` sobre `timestamp + "." + cuerpo crudo`.
- Rechazar timestamps de mas de 5 minutos (anti-replay).
- Responder 2xx rapido (< 5 s) y procesar despues; cualquier otra cosa cuenta como fallo y se reintenta.
- Ser idempotente por `x-linkrrss-event-id`.
- Tolerar desorden: usar el `sent_at` del cuerpo, no el orden de llegada.

### Costo

Cero. `pg_cron` y `pg_net` ya corren en el proyecto; el volumen es de decenas de eventos al dia.

### Riesgo

El despachador corre dentro de la base. Si un suscriptor esta caido, las filas se acumulan (con tope y alerta). Y hay que decidir quien puede registrar suscriptores: hoy cualquiera con acceso al SQL podria apuntar una URL a la que se le mandan mensajes de clientes. Por eso el registro de suscriptores debe quedar en una funcion con `service_role` y revision manual, nunca desde el navegador.

## Opcion B: que Instinct lea por el MCP

El servidor `link-rrss-mcp` ya existe y se consulta. Instinct podria consultar cada X minutos las conversaciones nuevas y guardar el cursor.

- Ventaja: no hay infraestructura nueva, y no hay que exponer ninguna URL.
- Desventaja: no es un aviso, es una consulta periodica; entre consulta y consulta no hay nada. Ademas hoy el MCP es de solo lectura y no tiene un cursor estable por negocio.

## Recomendacion

A para el aviso en tiempo real, B para relleno y reconciliacion (si el receptor estuvo caido, se puede pedir por MCP lo que falto). No implementar nada hasta decidir:

1. **Quien recibe**: Instinct (via webhook entrante) u otro sistema de LINK.
2. **Que eventos**: solo mensajes entrantes, o tambien conversaciones nuevas, envios, publicaciones.
3. **Que se manda en el cuerpo**: identificadores y texto del mensaje, o solo identificadores para que el receptor consulte el detalle por MCP. Mandar solo identificadores es mas seguro y evita duplicar datos de clientes.
4. **Quien administra suscriptores** y con que aprobacion.
