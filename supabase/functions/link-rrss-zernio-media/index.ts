// Captura de multimedia para el webhook de Zernio de LINK RRSS.
//
// Recibe el mismo evento que link-rrss-zernio-webhook y lo reenvia tal cual
// (misma firma, mismo cuerpo) para que la ingesta SQL y el espejo de Slack
// sigan funcionando igual. Despues, en segundo plano, baja los adjuntos y los
// guarda en el bucket privado link-rrss-media, y anota la ruta en
// link_rrss_messages.media.
//
// Ademas sube cada adjunto al hilo de Slack donde el espejo publico el mensaje
// (#recepcion, un hilo por conversacion), con el texto y la hora del mensaje.
// El archivo se sube como archivo de Slack: se baja del bucket privado y se
// manda con la API de Slack, nunca con una URL publica. Si un archivo es muy
// grande o Slack lo rechaza, el mensaje de texto ya esta publicado y se agrega
// una nota en el mismo hilo avisando que el adjunto no se pudo subir.
//
// Meta borra los archivos de WhatsApp a los pocos dias: hay que bajarlos al
// momento. Para Instagram y Facebook el adjunto trae un CDN que expira.

const UPSTREAM = "https://zgbnjlrxzvzpigmwidsp.supabase.co/functions/v1/link-rrss-zernio-webhook";
const ZERNIO_API = "https://api.zernio.com/v2";
const SLACK_API = "https://slack.com/api";
const BUCKET = "link-rrss-media";
// Transcripcion de notas de voz. El audio se manda al Worker de Cloudflare
// link-rrss-whisper, que corre el modelo Whisper de Workers AI (el mismo
// proveedor y modelo que ya usa LINK, sin sumar costos). El Worker valida la
// llamada contra Supabase con la llave de servicio: no hay llave nueva.
const WHISPER_URL = "https://link-rrss-whisper.gonzalogaraymunoz.workers.dev/";
const TRANSCRIBE_TIMEOUT_MS = 45000;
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

async function restPatch(path: string, payload: any): Promise<void> {
  await fetch(env("SUPABASE_URL") + "/rest/v1/" + path, {
    method: "PATCH",
    headers: { ...adminHeaders(), "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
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

// ---------------------------------------------------------------------------
// Slack: el espejo de #recepcion publica el texto del mensaje; aca se suben los
// archivos al mismo hilo, con el texto y la hora del mensaje.
// ---------------------------------------------------------------------------

function santiagoStamp(iso: string): string {
  const date = iso ? new Date(iso) : new Date();
  if (isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("es-CL", {
    timeZone: "America/Santiago",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("day")}/${get("month")}, ${get("hour")}:${get("minute")}`;
}

async function slackForm(method: string, form: URLSearchParams, token: string): Promise<any> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (_error) {
    return { ok: false, error: "http_" + res.status };
  }
}

// El hilo lo abre el espejo con la cabecera de la conversacion. Si todavia no
// esta (conversacion nueva, el espejo esta publicando), se espera un momento.
async function slackThreadFor(conversationKey: string): Promise<{ channel: string; threadTs: string | null; business: string }> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    let row: any = null;
    try {
      const rows = await restGet(
        "link_rrss_slack_threads?select=channel,thread_ts,business_name&conversation_key=eq." +
          encodeURIComponent(conversationKey) + "&limit=1",
      );
      row = rows[0] ?? null;
    } catch (_error) {
      row = null;
    }
    if (row && row.thread_ts && String(row.thread_ts) !== "pending") {
      return { channel: String(row.channel ?? ""), threadTs: String(row.thread_ts), business: String(row.business_name ?? "") };
    }
    if (!row && attempt >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { channel: env("SLACK_CHANNEL_ID"), threadTs: null, business: "" };
}

type SavedFile = {
  index: number;
  type: string | null;
  name: string;
  mime_type: string;
  path: string;
  size: number;
  media_id: string | null;
  stored_at: string;
  transcript?: string;
  transcript_error?: string;
};

// Devuelve { text } o { error }. Nunca lanza: si falla, el audio queda igual
// guardado y en el hilo se avisa que no se pudo transcribir.
async function transcribeAudio(bytes: Uint8Array, mime: string): Promise<{ text?: string; error?: string }> {
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!key) return { error: "sin llave de servicio" };
  try {
    const res = await fetch(WHISPER_URL, {
      method: "POST",
      headers: { "x-supabase-key": key, "Content-Type": mime || "application/octet-stream" },
      body: bytes,
      signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
    });
    if (!res.ok) return { error: "worker_" + res.status };
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true) return { error: String((data && data.error) || "respuesta invalida").slice(0, 120) };
    const text = String(data.text || "").replace(/\s+/g, " ").trim();
    if (!text) return { error: "sin voz detectable" };
    return { text };
  } catch (error) {
    return { error: String((error as Error).name === "TimeoutError" ? "tiempo agotado" : (error as Error).message).slice(0, 120) };
  }
}

async function uploadToSlack(
  token: string,
  channel: string,
  threadTs: string | null,
  caption: string,
  file: SavedFile,
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const start = await slackForm(
    "files.getUploadURLExternal",
    new URLSearchParams({ filename: file.name, length: String(file.size) }),
    token,
  );
  if (!start?.ok || !start.upload_url || !start.file_id) {
    return { ok: false, error: String(start?.error ?? "upload_url") };
  }
  const bytesRes = await fetch(env("SUPABASE_URL") + "/storage/v1/object/" + BUCKET + "/" + file.path, {
    headers: adminHeaders(),
    signal: AbortSignal.timeout(25000),
  });
  if (!bytesRes.ok) return { ok: false, error: "storage_" + bytesRes.status };
  const bytes = new Uint8Array(await bytesRes.arrayBuffer());
  const put = await fetch(String(start.upload_url), {
    method: "POST",
    headers: { "Content-Type": file.mime_type || "application/octet-stream" },
    body: bytes,
    signal: AbortSignal.timeout(30000),
  });
  if (!put.ok) return { ok: false, error: "upload_" + put.status };
  const form = new URLSearchParams();
  form.set("files", JSON.stringify([{ id: String(start.file_id), title: file.name }]));
  if (channel) form.set("channel_id", channel);
  if (threadTs) form.set("thread_ts", threadTs);
  if (caption) form.set("initial_comment", caption);
  const done = await slackForm("files.completeUploadExternal", form, token);
  if (!done?.ok) return { ok: false, error: String(done?.error ?? "complete") };
  const uploaded = Array.isArray(done.files) ? done.files[0] : null;
  return { ok: true, id: String(uploaded?.id ?? start.file_id) };
}

async function slackNote(token: string, channel: string, threadTs: string | null, text: string): Promise<void> {
  const form = new URLSearchParams();
  form.set("channel", channel);
  form.set("text", text);
  if (threadTs) form.set("thread_ts", threadTs);
  await slackForm("chat.postMessage", form, token);
}

function failureReason(error: string): string {
  if (error === "missing_scope") return "a la app de Slack le falta el permiso de archivos";
  if (error === "file_too_large") return "el archivo es muy grande";
  if (error.startsWith("storage_")) return "no se pudo leer el archivo guardado";
  return "Slack lo rechazo (" + error + ")";
}

// Sube los adjuntos del mensaje al hilo de Slack y deja anotado en media el
// archivo de Slack. Nunca lanza: la captura del archivo no puede depender de
// Slack, y el mensaje de texto ya salio por el espejo.
async function mirrorMediaToSlack(saved: SavedFile[], failures: { name: string; error: string }[], body: any): Promise<void> {
  const token = env("SLACK_BOT_TOKEN");
  if (!token) return;
  if (saved.length === 0 && failures.length === 0) return;
  const message = body?.message ?? {};
  const conversationKey = String(message.conversationId ?? "");
  if (!conversationKey) return;

  const target = await slackThreadFor(conversationKey);
  if (!target.channel) return;

  const messageExternal = String(message.platformMessageId ?? message.id ?? "");
  const filter = "link_rrss_messages?external_message_id=eq." + encodeURIComponent(messageExternal) +
    "&select=media,platform_created_at,direction,message&limit=1";
  let row: any = null;
  try {
    row = (await restGet(filter))[0] ?? null;
  } catch (_error) {
    row = null;
  }
  const previous: any[] = Array.isArray(row?.media) ? row.media : [];
  const previousByPath = new Map<string, any>();
  for (const item of previous) {
    if (item && item.path) previousByPath.set(String(item.path), item);
  }

  const stamp = santiagoStamp(String(row?.platform_created_at ?? message.sentAt ?? ""));
  const who = String(row?.direction ?? message.direction ?? "incoming") === "outgoing" ? "Nosotros" : "Cliente";
  const text = String(row?.message ?? message.text ?? "").trim();
  const business = target.business || "LINK";
  const header = `:inbox_tray: *${business}* · *${who}* · ${stamp}`;
  const bodyText = text.length > 0 ? text : "_(sin texto)_";

  const results = new Map<string, any>();
  const rejected: string[] = [];
  let position = 0;
  for (const file of saved) {
    const prior = previousByPath.get(String(file.path));
    if (prior && prior.slack_file_id) {
      results.set(file.path, { slack_file_id: prior.slack_file_id, slack_uploaded_at: prior.slack_uploaded_at ?? null });
      continue;
    }
    const caption = position === 0
      ? `${header}\n${bodyText}`
      : `${header}\n_Adjunto ${position + 1}: ${file.name}_`;
    position += 1;
    const out = await uploadToSlack(token, target.channel, target.threadTs, caption, file);
    if (out.ok) {
      results.set(file.path, { slack_file_id: out.id, slack_uploaded_at: new Date().toISOString() });
    } else {
      results.set(file.path, { slack_error: out.error });
      rejected.push(`${file.name}: ${failureReason(String(out.error ?? ""))}`);
    }
  }
  for (const failure of failures) {
    rejected.push(`${failure.name}: ${failureReason(String(failure.error))}`);
  }

  if (rejected.length > 0) {
    const note = `:warning: No se pudo subir ${rejected.length === 1 ? "el adjunto" : rejected.length + " adjuntos"} a Slack: ${rejected.join("; ")}. El archivo queda guardado en LINK RRSS.`;
    await slackNote(token, target.channel, target.threadTs, note).catch(() => null);
  }

  // La transcripcion va debajo del audio, en el mismo hilo. Si el audio no se
  // pudo transcribir queda la nota, para que el equipo sepa que hay que oirlo.
  for (const file of saved) {
    const prior = previousByPath.get(String(file.path));
    if (file.transcript) {
      if (prior && String(prior.transcript ?? "") === file.transcript) continue;
      await slackNote(
        token,
        target.channel,
        target.threadTs,
        `:memo: *Transcripción del audio:*\n${file.transcript}`,
      ).catch(() => null);
    } else if (file.transcript_error) {
      if (prior && String(prior.transcript_error ?? "") === file.transcript_error) continue;
      await slackNote(
        token,
        target.channel,
        target.threadTs,
        `:warning: No se pudo transcribir el audio (${file.transcript_error}). El archivo queda guardado en LINK RRSS.`,
      ).catch(() => null);
    }
  }

  if (results.size > 0) {
    const merged = saved.map((file) => ({ ...file, ...(results.get(file.path) ?? {}) }));
    await restPatch(filter.split("&select=")[0], { media: merged }).catch(() => null);
  }

  // El texto transcrito tambien queda en la fila del mensaje, para que la
  // conversacion se lea sin abrir el archivo. Solo se rellena si estaba vacia.
  const transcriptText = saved
    .map((file) => String(file.transcript ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  if (transcriptText && !String(row?.message ?? "").trim()) {
    await restPatch(filter.split("&select=")[0], { message: transcriptText }).catch(() => null);
  }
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

  const saved: SavedFile[] = [];
  const failures: { name: string; error: string }[] = [];
  for (const { attachment, index } of targets) {
    const fallbackName = safeName(attachment, index, mimeOf(attachment, null));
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
      if (!res.ok) {
        failures.push({ name: fallbackName, error: "zernio_" + res.status });
        continue;
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > MAX_BYTES) {
        failures.push({ name: fallbackName, error: "file_too_large" });
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0) continue;
      if (bytes.length > MAX_BYTES) {
        failures.push({ name: fallbackName, error: "file_too_large" });
        continue;
      }
      const mime = mimeOf(attachment, res.headers.get("content-type"));
      const name = safeName(attachment, index, mime);
      const path = accountExternal + "/" + (conversationExternal || "sin-conversacion") + "/" + messageExternal + "/" + index + "-" + name;
      const upload = await fetch(env("SUPABASE_URL") + "/storage/v1/object/" + BUCKET + "/" + path, {
        method: "POST",
        headers: { ...adminHeaders(), "Content-Type": mime, "x-upsert": "true" },
        body: bytes,
        signal: AbortSignal.timeout(20000),
      });
      if (!upload.ok) {
        failures.push({ name, error: "storage_write_" + upload.status });
        continue;
      }
      const entry: SavedFile = {
        index,
        type: attachment.type ?? null,
        name: attachment.name ?? name,
        mime_type: mime,
        path,
        size: bytes.length,
        media_id: mediaId || null,
        stored_at: new Date().toISOString(),
      };
      // Solo los audios se transcriben. Va antes de guardar la fila para que la
      // transcripcion quede en el mismo media[] de la conversacion.
      if (String(attachment.type) === "audio") {
        const heard = await transcribeAudio(bytes, mime);
        if (heard.text) entry.transcript = heard.text;
        else entry.transcript_error = heard.error ?? "no se pudo transcribir";
      }
      saved.push(entry);
    } catch (_error) {
      // Un adjunto que falla no puede tumbar el mensaje: el texto ya quedo guardado.
      failures.push({ name: fallbackName, error: "download_failed" });
    }
  }
  if (saved.length === 0 && failures.length === 0) return;

  const conversations = await restGet(
    "link_rrss_conversations?select=id&external_conversation_id=eq." + encodeURIComponent(conversationExternal) + "&limit=1",
  );
  const conversationId = conversations[0]?.id;
  const filter = conversationId
    ? "link_rrss_messages?conversation_id=eq." + encodeURIComponent(conversationId) + "&external_message_id=eq." + encodeURIComponent(messageExternal)
    : "link_rrss_messages?external_message_id=eq." + encodeURIComponent(messageExternal);
  if (saved.length > 0) {
    await restPatch(filter, { media: saved });
  }

  await mirrorMediaToSlack(saved, failures, body).catch(() => null);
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
