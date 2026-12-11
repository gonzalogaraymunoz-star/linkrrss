# LINK RRSS - cambios del 11 dic 2026 (rama `fix/linkrrss-flujo-20261211`)

Todo esta en rama. No se toco `main`, no se desplego nada, no se aplico ninguna migracion y no se mando ningun mensaje real por la API de Zernio.

## 1. Se corta la dependencia de `raw.githubusercontent.com`

**Que estaba mal.** La funcion desplegada `link-rrss-zernio` no tenia codigo: su `index.ts` eran 161 caracteres con un `import` a `raw.githubusercontent.com/gonzalogaraymunoz-star/linkrrss/8e278630.../supabase/functions/link-rrss-zernio/index.ts`. Si el repo se hace privado o GitHub falla, la funcion no arranca. Verificado tambien que ese archivo es identico al de `main`, asi que no hay diferencia funcional hoy; el problema es de dependencia, no de version.

**Que se hizo.**

| Archivo | Que |
|---|---|
| `supabase/functions/link-rrss-zernio-webhook/index.ts` (nuevo, 41 lineas) | Copia versionada de la funcion de entrada, que antes vivia solo en el panel de Supabase. Agrega `GET` de salud (200 JSON) y deja pasar el codigo 202. |
| `supabase/config.toml` (nuevo) | Fija `verify_jwt = true` para `link-rrss-zernio` y `false` para el webhook. |
| `scripts/deploy-supabase-functions.sh` (nuevo) | Despliegue reproducible con Supabase CLI. Se detiene si vuelve a aparecer un import remoto. |
| `docs/deploy-edge-functions.md` (nuevo) | Procedimiento y contexto. |

**Falta para cerrarlo:** desplegar `link-rrss-zernio` desde el repo (reemplaza el import por el codigo real) y `link-rrss-zernio-webhook` (para que acepte 202). Eso necesita `SUPABASE_ACCESS_TOKEN` y es el paso que Gonzalo tiene que autorizar.

## 2. El webhook ya no descarta cuentas por lista blanca

**Que estaba mal.** Dentro de `link_rrss_receive_zernio_webhook_v1` habia dos cuentas fijas (`6abebbe6d9f72fd725652227` WhatsApp y `6abeb97540b0c98ee1ab0b8e` Instagram) y un perfil fijo (`6abeb8973fabbfa5f131db47`). Cualquier otro negocio que conectara Zernio quedaba fuera, en silencio: el evento se respondia 204 y se perdia.

**Que se hizo.** `supabase/migrations/20261211120000_link_rrss_webhook_open_sources.sql` (171 lineas):

- La cuenta se resuelve contra `link_rrss_accounts` + `link_rrss_sources` (`provider='zernio'`), sin lista blanca. Si el mismo id externo aparece en dos fuentes, gana la que coincide con el perfil que trae el evento (lineas 104-113).
- Si la cuenta no esta dada de alta, el evento **no se pierde en silencio**: se guarda en `link_rrss_webhook_private.discarded_events` con motivo (`cuenta_no_dada_de_alta`, `cuenta_no_registrada_en_la_fuente`, `evento_sin_cuenta`), y se responde **202** para que Zernio no reintente en bucle (lineas 115-135).
- La tabla nueva guarda solo identificadores (plataforma, conversacion, mensaje, fecha), nunca el texto del mensaje (lineas 24-31).
- Se mantiene igual: HMAC sobre el cuerpo crudo con el secreto de Vault, comparacion en tiempo constante, deduplicacion por `event_id`, solo `message.received`, guardia de registros de prueba y los triggers que se saltan la inteligencia cuando el evento viene del webhook.

**Consulta de diagnostico:**

```sql
select reason, count(*) from link_rrss_webhook_private.discarded_events
 where received_at > now() - interval '7 days' group by 1 order by 2 desc;
```

## 3. Ventana de 24 horas y plantillas en el envio

**Que estaba mal.** `inbox.send` hacia `POST /v1/inbox/conversations/{id}/messages` con texto libre, sin mirar la ventana de 24 horas de WhatsApp ni ofrecer plantillas. Fuera de la ventana, Meta rechaza con 131047 y la app mostraba el error crudo.

**Que se hizo.** `supabase/functions/link-rrss-zernio/index.ts`:

| Linea | Que |
|---|---|
| 14 | `/v1/whatsapp/templates` agregado a las lecturas permitidas (`zernio.get`). |
| 1283-1317 | `whatsappWindow()`: calcula el ultimo mensaje entrante de la conversacion en las tablas locales y devuelve `open` / `closed` / `unknown` (sin datos locales no bloquea). |
| 1319-1333 | `approvedTemplates()`: lista las plantillas `APPROVED` de la cuenta via Zernio. |
| 1335-1384 | `inbox.send`: si es WhatsApp y la ventana esta cerrada, responde **409** con `code: "whatsapp_window_closed"`, la ventana calculada y la lista de plantillas aprobadas. Acepta `template` en el cuerpo para mandar una plantilla. Si Meta igual rechaza con 131047 (o 470), traduce el error a la misma forma clara. |
| 1386-1398 | Accion nueva `inbox.templates`: lista plantillas y, si se pasa `conversation_id`, el estado de la ventana. |

El formato de plantilla es el de Zernio: `{ template: { elements: [{ name, language, components }] } }`.

**Nota:** la app todavia no muestra la lista de plantillas; hoy el mensaje de error ya es claro y el 409 trae los datos para cuando se agregue la interfaz. Cambiar la interfaz es cambio de front (Worker), fuera de esta rama.

## 4. Aislamiento por negocio (preparado, NO aplicado)

**Que estaba mal.** Las 49 politicas (26 tablas) de `link_rrss_*` solo comprueban `link_world_is_member()`: cualquier miembro activo de LINK (rol owner/admin/editor en `app_members`) lee y escribe los datos de todos los negocios. El edge function hace la misma comprobacion y tampoco mira el negocio.

**Que se hizo.** `supabase/migrations/20261211120200_link_rrss_business_isolation.sql` (214 lineas):

- Tabla nueva `link_rrss_business_members` (business_id, user_id, rol manager/viewer, estado) con su RLS: cada uno ve su fila, el owner administra.
- `link_rrss_can_access_business(business_id)`: el owner de LINK ve todo; el resto solo los negocios donde figura activo.
- Helpers que traducen fila a negocio: `link_rrss_business_of_source / _of_account / _of_conversation / _of_message / _of_post / _of_studio_project`.
- Un bloque `do` reemplaza **todas** las politicas de las 26 tablas `link_rrss_*` por cuatro por tabla (select/insert/update/delete) que exigen membresia LINK **y** acceso al negocio. `link_rrss_agent_credentials` y `link_rrss_draft_upload_tokens` quedan fuera (no tienen politicas, son solo de service_role).
- Semilla que conserva el acceso actual (todos los miembros activos con acceso a todos los negocios), marcada para que se pueda borrar en una edicion.

**Lo que hay que decidir antes de aplicarla:**

1. Quien ve cada negocio. Hoy no existe esa relacion en LINK: no hay tabla de miembros por negocio para LINKRRSS (`link_sales_members` y `link_lama_intake_members` son de otras areas).
2. Si se aplica **sin** la semilla, solo el owner conserva acceso y el resto de los miembros se queda sin ver nada.
3. Probar con un usuario no-owner antes de produccion.

**Costo conocido:** las politicas de `link_rrss_messages` llaman a una funcion que resuelve negocio con 4 joins por fila. Con el volumen actual es aceptable; si molesta, el siguiente paso es denormalizar `business_id` en `link_rrss_conversations` y `link_rrss_messages` con un trigger.

## 5. Correo del negocio

`supabase/migrations/20261211120100_link_rrss_source_email.sql` (26 lineas): columnas opcionales `link_rrss_profiles.email` y `link_rrss_sources.email`, con indices por `lower(email)`. No rellena nada hacia atras. El edge function ya acepta `email` en `source.create` y lo guarda en el perfil y en la fuente (`index.ts` lineas 1008, 1025, 1066, 1086-1090).

## 6. Ruta de salida

`docs/linkrrss-salida-de-eventos-diseno.md`: diseno de bandeja de salida con `pg_cron` + `pg_net` (ya instalados, costo cero), firma HMAC por suscriptor con secreto en Vault, reintentos 1 min / 5 min / 30 min / 2 h / 6 h / 24 h, dedupe por `event_id`, y lo que tiene que implementar el receptor. Incluye la alternativa de que Instinct lea por el MCP y cuatro decisiones abiertas. **No implementado.**

## Bug extra encontrado y corregido

En `fullSync` (que corre al abrir la app y al dar de alta una fuente) habia una linea copiada de `inboxSync`:

```js
if(machineScope && changed.length>30)throw new Error("machine_sync_limit");
```

En `fullSync` ni `machineScope` ni `changed` existen, asi que lanzaba `ReferenceError` en la primera cuenta con inbox y cortaba la sincronizacion completa (el `try` de la funcion lo atrapaba y el resumen quedaba con error). Eliminada. El `tsc --noEmit` deja de reportar esos dos errores; quedan solo tres avisos de tipos de Deno que ya estaban antes.

## Lo que necesita despliegue

1. Migraciones, en este orden: `20261211120000` (webhook), `20261211120100` (correo). La `20261211120200` (aislamiento) **no** va hasta que Gonzalo decida.
2. `link-rrss-zernio-webhook` (para aceptar 202 y tener GET de salud).
3. `link-rrss-zernio` (codigo real en vez del import; trae ventana de 24 h, plantillas y el arreglo de `fullSync`).

Ninguno de los tres publica nada en Cloudflare: son Supabase. El Worker `linkrrss` sigue intacto en `main`.

## Lo que necesita decision de Gonzalo

1. Aplicar o no el aislamiento por negocio, y con que semilla.
2. Autorizar el despliegue de las funciones (necesita `SUPABASE_ACCESS_TOKEN`).
3. La ruta de salida: receptor, eventos, contenido del cuerpo y quien administra suscriptores.
4. Si se agrega el campo de correo en la pantalla de alta de fuente (cambio de front).
