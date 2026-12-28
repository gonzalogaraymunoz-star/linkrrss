// Captura de multimedia para el webhook de Zernio de LINK RRSS.
//
// Recibe el mismo evento que link-rrss-zernio-webhook y lo reenvia tal cual
// (misma firma, mismo cuerpo) para que la ingesta SQL y el espejo de Slack
// sigan funcionando igual. Despues, en segundo plano, baja los adjuntos y los
// guarda en el bucket privado link-rrss-media, y anota la ruta en
// link_rrss_messages.media.
//
// Meta borra los archivos de WhatsApp a los pocos dias: hay que bajarlos al
// momento. Para Instagram y Facebook el adjunto trae un CDN que expira.

const UPSTREAM = "https://zgbnjlrxzvzpigmwidsp.supabase.co/functions/v1/link-rrss-zernio-webhook";
const ZERNIO_API = "https://api.zernio.com/v2";
const BUCKET = "link-rrss-media";
const MAX_BYTES = 20 * 1024 * 1024;
const CAPTURABLE = new Set(["image", "video", "audio", "file", "sticker", "document"]);

function env(name: string): string {
  return Deno.env.get(name) ?? "";
}

function adminHeaders(): Record<string, string> {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  return { apikey: key, Authorization: "Bearer " + key };
}

async function restGet(path: string): Promise<any[]> {
  const res = await fetch(env("SUPABASE_URL") + "/rest/v1/" + path, {
    headers: adminHeaders(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("rest " + res.status);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function zernioKeyFor(accountExternal: string, platform: string): Promise<string | null> {
  const accounts = await restGet(
    "link_rrss_accounts?select=source_id&external_account_id=eq." + encodeURIComponent(accountExternal) +
      "&platform=eq." + encodeURIComponent(platform) + "&limit=1",
  );
  const sourceId = accounts[0]?.source_id;
  if (!sourceId) return null;
  const sources = await restGet("link_rrss_sources?select=vault_secret_id&id=eq." + encodeURIComponent(sourceId) + "&limit=1");
  const secretId = sources[0]?.vault_secret_id;
  if (!secretId) return null;
  const res = await fetch(env("SUPABASE_URL") + "/rest/v1/rpc/link_rrss_read_secret", {
    method: "POST",
    headers: { ...adminHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ p_secret_id: secretId }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const value = await res.json();
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mediaIdOf(attachment: any): string {
  const direct = attachment?.id ?? attachment?.payload?.id ?? attachment?.mediaId ?? null;
  return direct ? String(direct) : "";
}

function mimeOf(attachment: any, fallback: string | null): string {
  return String(attachment?.mimeType ?? attachment?.payload?.mimeType ?? fallback ?? "application/octet-stream");
}

function extensionFor(mime: string, type: string): string {
  const table: Record<string, string> = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
    "video/mp4": "mp4", "video/3gpp": "3gp", "application/pdf": "pdf",
  };
  const clean = mime.split(";")[0].trim().toLowerCase();
  if (table[clean]) return table[clean];
  if (type === "image") return "jpg";
  if (type === "audio") return "ogg";
  if (type === "video") return "mp4";
  return "bin";
}

function safeName(attachment: any, index: number, mime: string): string {
  const raw = String(attachment?.name ?? "").trim();
  const base = raw.length > 0 ? raw : String(attachment?.type ?? "adjunto") + "-" + index;
  const clean = base.replace(/[^\w.\-]+/g, "_").slice(0, 80);
  return clean.indexOf(".") >= 0 ? clean : clean + "." + extensionFor(mime, String(attachment?.type ?? ""));
}

async function captureMedia(body: any): Promise<void> {
  if (!body || body.event !== "message.received") return;
  const message = body.message ?? {};
  const attachments: any[] = Array.isArray(message.attachments) ? message.attachments : [];
  const targets = attachments
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => attachment && CAPTURABLE.has(String(attachment.type)) && (mediaIdOf(attachment) !== "" || attachment.url));
  if (targets.length === 0) return;

  const platform = String(message.platform ?? "");
  const accountExternal = String(body?.account?.accountId ?? body?.account?.id ?? message.accountId ?? "");
  const conversationExternal = String(message.conversationId ?? "");
  const messageExternal = String(message.platformMessageId ?? message.id ?? "");
  if (!accountExternal || !messageExternal) return;

  let apiKey: string | null = null;
  if (platform === "whatsapp") {
    apiKey = await zernioKeyFor(accountExternal, platform);
    if (!apiKey) return;
  }

  const saved: any[] = [];
  for (const { attachment, index } of targets) {
    try {
      const mediaId = mediaIdOf(attachment);
      let res: Response;
      if (platform === "whatsapp" && mediaId !== "") {
        res = await fetch(ZERNIO_API + "/channels/whatsapp/" + encodeURIComponent(accountExternal) + "/media/" + encodeURIComponent(mediaId), {
          headers: { Authorization: "Bearer " + apiKey },
          signal: AbortSignal.timeout(20000),
        });
      } else if (attachment.url) {
        res = await fetch(String(attachment.url), {
          headers: apiKey ? { Authorization: "Bearer " + apiKey } : {},
          signal: AbortSignal.timeout(20000),
        });
      } else {
        continue;
      }
      if (!res.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_BYTES) continue;
      const mime = mimeOf(attachment, res.headers.get("content-type"));
      const name = safeName(attachment, index, mime);
      const path = accountExternal + "/" + (conversationExternal || "sin-conversacion") + "/" + messageExternal + "/" + index + "-" + name;
      const upload = await fetch(env("SUPABASE_URL") + "/storage/v1/object/" + BUCKET + "/" + path, {
        method: "POST",
        headers: { ...adminHeaders(), "Content-Type": mime, "x-upsert": "true" },
        body: bytes,
        signal: AbortSignal.timeout(20000),
      });
      if (!upload.ok) continue;
      saved.push({
        index,
        type: attachment.type ?? null,
        name: attachment.name ?? name,
        mime_type: mime,
        path,
        size: bytes.length,
        media_id: mediaId || null,
        stored_at: new Date().toISOString(),
      });
    } catch (_error) {
      // Un adjunto que falla no puede tumbar el mensaje: el texto ya quedo guardado.
    }
  }
  if (saved.length === 0) return;

  const conversations = await restGet(
    "link_rrss_conversations?select=id&external_conversation_id=eq." + encodeURIComponent(conversationExternal) + "&limit=1",
  );
  const conversationId = conversations[0]?.id;
  const filter = conversationId
    ? "link_rrss_messages?conversation_id=eq." + encodeURIComponent(conversationId) + "&external_message_id=eq." + encodeURIComponent(messageExternal)
    : "link_rrss_messages?external_message_id=eq." + encodeURIComponent(messageExternal);
  await fetch(env("SUPABASE_URL") + "/rest/v1/" + filter, {
    method: "PATCH",
    headers: { ...adminHeaders(), "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ media: saved }),
    signal: AbortSignal.timeout(8000),
  });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const signature = req.headers.get("x-zernio-signature") ?? "";
  if (!/^[0-9a-f]{64}$/.test(signature)) return new Response(null, { status: 401 });
  const raw = await req.text();
  if (new TextEncoder().encode(raw).byteLength > 1048576) return new Response(null, { status: 413 });

  try {
    const upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-zernio-signature": signature },
      body: raw,
      signal: AbortSignal.timeout(25000),
    });
    if (upstream.status >= 500) return new Response(null, { status: 503 });
  } catch (_error) {
    return new Response(null, { status: 503 });
  }

  // @ts-ignore EdgeRuntime existe en el runtime de Supabase
  EdgeRuntime.waitUntil(
    (async () => {
      try {
        await captureMedia(JSON.parse(raw));
      } catch (_error) {
        // silencio: la captura nunca cambia la respuesta del webhook
      }
    })(),
  );

  return new Response(null, { status: 204 });
});
