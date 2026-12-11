Deno.serve(async (req: Request) => {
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
    return new Response(null, { status: [204, 400, 401, 413, 503].includes(status) ? status : 503 });
  } catch {
    return new Response(null, { status: 503 });
  }
});
