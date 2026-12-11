// Entrada de eventos de Zernio para LINK RRSS.
// Este archivo es la copia versionada de la funcion desplegada en Supabase
// (proyecto LINK CONTROL CENTRAL, zgbnjlrxzvzpigmwidsp). Antes vivia solo en
// el panel de Supabase; ahora el repo es la fuente de verdad y se despliega con
// scripts/deploy-supabase-functions.sh.
//
// No lleva logica de negocio: valida la firma y delega en la funcion SQL
// public.link_rrss_receive_zernio_webhook_v1 (ver migracion
// 20261211120000_link_rrss_webhook_open_sources.sql), que es donde se verifica
// el HMAC sobre el cuerpo crudo, se deduplica por event_id y se guarda.
Deno.serve(async (req: Request) => {
  if (req.method === "GET") {
    return new Response(JSON.stringify({ ok: true, function: "link-rrss-zernio-webhook" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const signature = req.headers.get("x-zernio-signature");
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return new Response(null, { status: 401 });
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const url = Deno.env.get("SUPABASE_URL");
  if (!key || !url) return new Response(null, { status: 503 });
  try {
    const body = await req.text();
    if (new TextEncoder().encode(body).byteLength > 1048576) return new Response(null, { status: 413 });
    const result = await fetch(url + "/rest/v1/rpc/link_rrss_receive_zernio_webhook_v1", {
      method: "POST",
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_body: body, p_signature: signature }),
      signal: AbortSignal.timeout(3200),
    });
    if (!result.ok) return new Response(null, { status: 503 });
    const status = await result.json();
    // 202 = evento valido de una cuenta que no esta dada de alta: se acepta y se
    // registra como descartado, para que Zernio no reintente en bucle.
    return new Response(null, { status: [204, 202, 400, 401, 413, 503].includes(status) ? status : 503 });
  } catch {
    return new Response(null, { status: 503 });
  }
});
