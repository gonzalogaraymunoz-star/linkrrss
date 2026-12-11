# Desplegar las edge functions de LINK RRSS

Las funciones viven en el repo y se despliegan desde el repo. No se editan en el panel de Supabase.

## Que habia antes

La funcion desplegada `link-rrss-zernio` (la que envia mensajes y publica) no tenia codigo propio: su `index.ts` eran 161 caracteres,

```
import 'https://raw.githubusercontent.com/gonzalogaraymunoz-star/linkrrss/8e278630.../supabase/functions/link-rrss-zernio/index.ts';
```

Es decir, en cada arranque en frio Supabase bajaba el codigo desde GitHub. Dos problemas: si el repo se hace privado o GitHub falla, la funcion no arranca; y el codigo efectivo es un commit viejo (8e278630, 17 nov 2026), no lo que hay en `main`.

La funcion de entrada `link-rrss-zernio-webhook` si tenia codigo propio, pero vivia solo en el panel. Su copia versionada esta en la rama `backup/lama-zernio-webhook-production` y desde esta rama tambien en `supabase/functions/link-rrss-zernio-webhook/`.

## Como se despliega ahora

```bash
export SUPABASE_ACCESS_TOKEN=...      # token personal de Supabase, nunca en el repo
bash scripts/deploy-supabase-functions.sh            # las dos
bash scripts/deploy-supabase-functions.sh webhook    # solo la de entrada
bash scripts/deploy-supabase-functions.sh zernio     # solo la de salida
```

El script:

1. Se detiene si alguna funcion vuelve a importar codigo desde `raw.githubusercontent.com`.
2. Despliega `link-rrss-zernio-webhook` con `--no-verify-jwt` (Zernio no manda JWT; la firma HMAC se valida en la funcion SQL).
3. Despliega `link-rrss-zernio` con verificacion de JWT (la llama la app con la sesion LINK).
4. Hace dos comprobaciones: `GET` de la entrada debe responder 200 con JSON, y `POST` de la salida sin sesion debe responder 401.

El archivo se sube sin permiso de ejecucion (GitHub lo guarda como 100644): por eso los comandos de arriba usan `bash`. Si se clona el repo, `chmod +x scripts/deploy-supabase-functions.sh`.

`supabase/config.toml` fija el `verify_jwt` de cada funcion, para que no dependa de recordar flags.

## Que cambia al desplegar `link-rrss-zernio`

El codigo pasa a ser el del repo (`supabase/functions/link-rrss-zernio/index.ts`), que hoy es identico al del commit 8e278630 mas los cambios de esta rama:

- ventana de 24 horas y plantillas de WhatsApp en `inbox.send` (ver `docs/linkrrss-cambios-2026-12-11.md`);
- accion nueva `inbox.templates`;
- `/v1/whatsapp/templates` habilitado en la lista de lecturas permitidas;
- `source.create` acepta y guarda `email`;
- se quita una linea rota en `fullSync` que lanzaba `ReferenceError: machineScope is not defined` y cortaba la sincronizacion completa.

Despues de desplegar, la primera llamada puede tardar mas (arranque en frio) y el panel de Supabase mostrara una version nueva con el codigo completo en vez del import.

## Antes de desplegar

- El despliegue de `link-rrss-zernio` no publica nada en Cloudflare; solo cambia la funcion de Supabase.
- El despliegue de la entrada cambia la logica de que eventos entran. Requiere la migracion `20261211120000_link_rrss_webhook_open_sources.sql` aplicada, porque la funcion nueva llama al RPC con la misma firma pero espera el codigo 202. Si la migracion no esta aplicada, la funcion sigue funcionando (el RPC viejo nunca devuelve 202).
