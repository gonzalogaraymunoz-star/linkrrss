# Respaldo de las funciones antes del despliegue del 11 dic 2026

Codigo que estaba desplegado en Supabase (proyecto LINK CONTROL CENTRAL, `zgbnjlrxzvzpigmwidsp`) justo antes de reemplazarlo, leido del panel el 11 dic 2026 12:53 (hora de Santiago).

- `link-rrss-zernio.index.ts`: 161 caracteres, un `import` a `raw.githubusercontent.com` del commit 8e278630. Es todo lo que tenia la funcion de envio.
- `link-rrss-zernio-webhook.index.ts`: 23 lineas, la version que solo vivia en el panel de Supabase.

## Como volver atras

1. Panel de Supabase > Edge Functions > la funcion > pestaña Code.
2. Seleccionar todo el editor y pegar el archivo correspondiente de esta carpeta.
3. Pulsar "Deploy updates".

Las migraciones no se revierten con esto: la de webhook (`20261211120000`) se revierte volviendo a ejecutar la definicion anterior de `link_rrss_receive_zernio_webhook_v1` (esta en la rama `backup/lama-zernio-webhook-production`); la de correo (`20261211120100`) se revierte con `alter table ... drop column email` en las dos tablas.
