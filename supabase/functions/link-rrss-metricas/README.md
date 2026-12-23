# link-rrss-metricas

Lectura de métricas de cuenta y de publicación con el Social SDK
(`@opencoredev/social-sdk`) sobre el backend gestionado de Zernio.

Es una función aparte, solo lectura. No reemplaza nada de `link-rrss-zernio`:
publicar, inbox y sincronización siguen por el camino de siempre.

## Qué lee

- `social.accounts.list` → cuentas conectadas de la fuente.
- `social.analytics.getAccountMetrics` → seguidores y métricas de cuenta.
- `social.posts.list` → últimas publicaciones.
- `social.analytics.getPostMetrics` → impresiones, alcance, likes, comentarios,
  compartidos, guardados, vistas y clics por publicación.

Nada más. No publica, no responde, no marca leído, no toca cuentas de clientes.

## La bandera

Está apagada por defecto. Sin la variable, la función responde
`501 { ok: false, error: "metrics_sdk_disabled" }` y no sale a la red.

- Encender: `LINK_RRSS_METRICS_SDK=on` en los secretos de la función.
- Apagar: borrar la variable o poner `off`. Vuelve a responder 501.

Acepta `on`, `true`, `1`, `yes` (sin distinguir mayúsculas).

## Credencial por negocio

Usa el mismo esquema que ya existe: `link_rrss_sources.vault_secret_id` →
RPC `link_rrss_read_secret`. La API key nunca se guarda en el navegador ni se
devuelve en la respuesta. El `tenantId` que se pasa al SDK es el `business_id`
del perfil, para que cada negocio quede con su propia clave.

## Llamada

`POST /functions/v1/link-rrss-metricas` con sesión LINK (miembro) en
`Authorization: Bearer <jwt>`:

```json
{
  "business_id": "uuid-del-negocio",
  "platform": "instagram",
  "post_limit": 10,
  "post_metrics_limit": 5
}
```

`source_id` también sirve si se conoce. `platform` y `account_id` son opcionales
para acotar.

Respuesta:

```json
{
  "ok": true,
  "source": { "id": "...", "label": "...", "business_id": "..." },
  "reader": "social-sdk@0.6.0",
  "read_at": "2026-12-23T00:30:00.000Z",
  "accounts": [
    {
      "platform": "instagram",
      "account_id": "6aed3c24af85527849b15a22",
      "handle": "gonzaviejoloco",
      "status": "connected",
      "metrics": { "followers": 3119 },
      "extra_metrics": {},
      "measured_at": "2026-12-22T11:33:23.354Z"
    }
  ],
  "posts": [
    {
      "post_id": "18115341983250535",
      "url": "https://www.instagram.com/reel/DgvbcFvBb13/",
      "published_at": "2026-12-09T20:24:59.000Z",
      "metrics": { "impressions": 1514, "reach": 847, "likes": 52, "comments": 17, "shares": 4, "saves": 3, "clicks": 0, "views": 1514 },
      "extra_metrics": { "reposts": 0 }
    }
  ],
  "errors": []
}
```

Los errores por paso (métricas de cuenta, lista de publicaciones, métricas de
una publicación) no tumban la respuesta: se devuelven en `errors` y el resto
llega igual. `ok` es `true` solo cuando no hubo ninguno.

## Lo que se comprobó

Contra la cuenta de Viejo Loco (@gonzaviejoloco), con su token de Zernio,
solo GETs:

- 1 cuenta conectada, Instagram, estado `connected`.
- Cuenta: 3.119 seguidores.
- 10 publicaciones devueltas, 2 de feed y 8 historias (las historias vienen sin
  texto y con URL `/stories/`, así que se filtran: no sirven para un calendario).
- Reel del 9 de diciembre: 1.514 impresiones, 847 de alcance, 52 likes,
  17 comentarios, 4 compartidos, 3 guardados.
- Post del 30 de noviembre: 1.279 impresiones, 443 de alcance, 67 likes,
  10 comentarios, 1 compartido, 0 guardados.

Corrido en Node 22 y en Deno 2.9 (el runtime de las Edge Functions): el import
`npm:` del SDK y las cuatro lecturas funcionan en los dos.

## Límites conocidos

- `posts.list` pide `source=external`: devuelve lo sincronizado desde la
  plataforma, no lo que se publicó desde Zernio. No hay publicaciones creadas
  desde Zernio en la ventana para probarlo, así que queda como límite probable.
- `analytics.getReport` (informe por rango de fechas) está en la interfaz pero
  Zernio no lo implementa. Un cierre mensual hay que armarlo juntando estas
  fotos.
- Las historias no traen texto ni métricas útiles por esta vía.
- El SDK declara Node 22.12+ y Bun. Deno funciona (probado), pero no es un
  runtime declarado por el paquete: la primera prueba en producción es un
  deploy con la bandera encendida en un negocio, y si el import falla se apaga
  la bandera y no queda nada roto.
