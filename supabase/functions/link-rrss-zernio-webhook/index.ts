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
//
// Ademas publica cada mensaje en Slack (#recepcion), un hilo por conversacion:
// el primer mensaje de una conversacion abre el hilo con la cabecera (negocio,
// red, cliente) y los demas entran como respuestas, marcados como cliente o
// como nuestros. El token del bot y el canal viven en los secretos de la
// funcion (SLACK_BOT_TOKEN, SLACK_CHANNEL_ID).

const SLACK_API = "https://slack.com/api";

// ---------------------------------------------------------------------------
// Aviso de fuera de horario.
//
// Si entra un mensaje del cliente fuera del horario de atencion, el equipo
// recibe un aviso en el mismo hilo de esa conversacion (nunca un hilo nuevo) y
// al cliente no se le manda nada, ni un acuse. El horario se lee de la
// variable LAMA_ATTENTION_HOURS (formato "08:00-21:00"), en zona America/
// Santiago y para todos los dias; si la variable no existe o no se entiende se
// usa ese mismo rango por defecto.
// ---------------------------------------------------------------------------

const ATTENTION_TZ = "America/Santiago";
const ATTENTION_DEFAULT = "08:00-21:00";

function attentionBounds(): { start: number; end: number; label: string } {
  const parse = (value: string) => {
    const m = value.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?$/);
    if (!m) return null;
    const start = Number(m[1]) * 60 + Number(m[2] ?? "0");
    const end = Number(m[3]) * 60 + Number(m[4] ?? "0");
    if (!(start >= 0 && start < 1440 && end > start && end <= 1440)) return null;
    return { start, end };
  };
  const raw = String(env("LAMA_ATTENTION_HOURS") || "").trim();
  const bounds = parse(raw) ?? parse(ATTENTION_DEFAULT) ?? { start: 480, end: 1260 };
  const hhmm = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  return { start: bounds.start, end: bounds.end, label: `${hhmm(bounds.start)}–${hhmm(bounds.end)}` };
}

function localClock(date: Date): { minutes: number; label: string; day: string } {
  const parts = new Intl.DateTimeFormat("es-CL", {
    timeZone: ATTENTION_TZ,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "0";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  return {
    minutes: hour * 60 + minute,
    label: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    day: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

type AnyJson = Record<string, any>;

function env(name: string): string {
  return Deno.env.get(name) ?? "";
}

function escapeSlack(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// El cliente escribe en WhatsApp con marcado propio: **negrita** con dos
// asteriscos, y a veces viñetas con un asterisco suelto. Slack solo entiende
// *negrita*, asi que se traduce al publicar para que no se vean asteriscos
// literales en el hilo.
function slackMarkup(raw: string): string {
  let out = raw.replace(/\*\*([^*]+?)\*\*/gs, "*$1*");
  out = out.replace(/\*\*/g, "*");
  out = out.replace(/^[ \t]*\*[ \t]+/gm, "• ");
  return out;
}

function sectionBlock(text: string): AnyJson {
  return { type: "section", text: { type: "mrkdwn", text } };
}

// Un bloque section de Slack admite 3000 caracteres de mrkdwn. Los mensajes
// largos se parten en varios bloques para que no se pierda nada.
function slackSections(body: string, limit = 2900): AnyJson[] {
  const blocks: AnyJson[] = [];
  let current = "";
  const push = () => {
    if (current) blocks.push(sectionBlock(current));
    current = "";
  };
  for (const line of body.split("\n")) {
    let rest = line;
    while (rest.length > limit) {
      push();
      blocks.push(sectionBlock(rest.slice(0, limit)));
      rest = rest.slice(limit);
    }
    const candidate = current ? `${current}\n${rest}` : rest;
    if (candidate.length > limit) {
      push();
      current = rest;
    } else {
      current = candidate;
    }
  }
  if (current || blocks.length === 0) blocks.push(sectionBlock(current || "_(sin texto)_"));
  return blocks;
}

function santiagoTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("es-CL", {
      timeZone: "America/Santiago",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return iso;
  }
}

function networkLabel(platform: string): string {
  const value = String(platform ?? "").toLowerCase();
  if (value === "instagram") return "Instagram DM";
  if (value === "whatsapp") return "WhatsApp";
  if (value === "facebook" || value === "messenger") return "Messenger";
  return value ? value : "Mensaje";
}

function attachmentKindLabel(list: any): string {
  if (!Array.isArray(list) || list.length === 0) return "mensaje";
  const kind = String(list[0]?.type ?? "").toLowerCase();
  if (kind === "image" || kind === "sticker") return "imagen";
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  if (kind === "file") return "archivo";
  return "adjunto";
}

function attachmentNote(list: any): string {
  if (!Array.isArray(list) || list.length === 0) return "";
  const counts = new Map<string, number>();
  for (const item of list) {
    const kind = String(item?.type ?? "archivo");
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return Array.from(counts.entries()).map(([kind, total]) => `${total} ${kind}`).join(", ");
}

let cachedSlackToken = "";

async function slackToken(): Promise<string> {
  if (cachedSlackToken) return cachedSlackToken;
  try {
    const config = await db("link_rrss_poll_config?name=eq.slack_bot_token&select=secret_id");
    const row = Array.isArray(config) ? config[0] : null;
    if (row && row.secret_id) {
      const value = await secretById(String(row.secret_id));
      if (value) {
        cachedSlackToken = value;
        return value;
      }
    }
  } catch {
    // sin Vault se usa el secreto de la funcion
  }
  cachedSlackToken = env("SLACK_BOT_TOKEN");
  return cachedSlackToken;
}

async function slackCall(method: string, payload: AnyJson): Promise<AnyJson> {
  const token = await slackToken();
  if (!token) throw new Error("slack_token_missing");
  const response = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => null);
  if (!data || data.ok !== true) throw new Error(`slack_${method}_${(data && data.error) || response.status}`);
  return data as AnyJson;
}

async function db(path: string, init: RequestInit = {}): Promise<any> {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("db_env_missing");
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`db_${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function resolveBusiness(accountId: string): Promise<{ id: string; name: string } | null> {
  const accounts = await db(
    `link_rrss_accounts?external_account_id=eq.${encodeURIComponent(accountId)}&select=id,source_id`,
  );
  const account = Array.isArray(accounts) ? accounts[0] : null;
  if (!account || !account.source_id) return null;
  const sources = await db(`link_rrss_sources?id=eq.${account.source_id}&select=profile_id`);
  const source = Array.isArray(sources) ? sources[0] : null;
  if (!source || !source.profile_id) return null;
  const profiles = await db(`link_rrss_profiles?id=eq.${source.profile_id}&select=business_id`);
  const profile = Array.isArray(profiles) ? profiles[0] : null;
  if (!profile || !profile.business_id) return null;
  const businesses = await db(`link_world_businesses?id=eq.${profile.business_id}&select=name`);
  const business = Array.isArray(businesses) ? businesses[0] : null;
  return { id: String(profile.business_id), name: String((business && business.name) || "LINK") };
}

async function claimThread(conversationKey: string, channel: string, accountId: string): Promise<boolean> {
  const rows = await db("link_rrss_slack_threads", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify([{ conversation_key: conversationKey, channel, thread_ts: "pending", account_id: accountId }]),
  });
  return Array.isArray(rows) && rows.length > 0;
}

// Historial de la conversacion tal como quedo guardado en LINK RRSS. Se
// publica en el hilo cuando se abre, para que el equipo resuelva desde Slack
// sin volver a WhatsApp.
async function conversationHistory(conversationKey: string): Promise<AnyJson[]> {
  const convs = await db(
    `link_rrss_conversations?external_conversation_id=eq.${encodeURIComponent(conversationKey)}&select=id&order=last_seen_at.desc&limit=1`,
  );
  const conv = Array.isArray(convs) ? convs[0] : null;
  if (!conv || !conv.id) return [];
  const rows = await db(
    `link_rrss_messages?conversation_id=eq.${encodeURIComponent(String(conv.id))}&select=direction,sender_name,message,sent_via,platform_created_at,external_message_id&order=platform_created_at.asc&limit=400`,
  );
  return Array.isArray(rows) ? rows : [];
}

function historyLine(row: AnyJson, businessName: string): { rich: string; plain: string } {
  const body = String(row.message ?? "").trim() || "_(sin texto)_";
  const when = santiagoTime(String(row.platform_created_at ?? ""));
  const ours = String(row.direction ?? "") !== "incoming";
  const who = ours ? "Nosotros" : "Cliente";
  const icon = ours ? ":outbox_tray:" : ":inbox_tray:";
  const via = ours && row.sent_via ? ` · ${escapeSlack(String(row.sent_via))}` : "";
  const biz = escapeSlack(businessName);
  return {
    rich: `${icon} *${biz}* · *${who}*${via} · ${when}\n${escapeSlack(slackMarkup(body))}`,
    plain: `${businessName} · ${who} · ${when}: ${body}`,
  };
}

// Publica el historial previo al mensaje que abre el hilo. El mensaje que
// dispara entra despues, completo, como respuesta normal.
async function postHistory(
  channel: string,
  threadTs: string,
  conversationKey: string,
  message: AnyJson,
  businessName: string,
): Promise<void> {
  let rows: AnyJson[] = [];
  try {
    rows = await conversationHistory(conversationKey);
  } catch {
    return;
  }
  const triggerId = String(message.id ?? "");
  const triggerAt = String(message.sentAt ?? "");
  const triggerBody = String(message.text ?? "").trim();
  const filtered = rows.filter((row) => {
    if (triggerId && String(row.external_message_id ?? "") === triggerId) return false;
    if (triggerAt && String(row.platform_created_at ?? "") === triggerAt) return false;
    return true;
  });
  // Si la base guardo el mensaje con otro id, el ultimo de la lista es el que
  // acaba de entrar: se descarta para no publicarlo dos veces.
  if (filtered.length === rows.length && filtered.length > 0) {
    const last = filtered[filtered.length - 1];
    if (String(last.message ?? "").trim() === triggerBody) filtered.pop();
  }
  // LINK RRSS guarda algunas veces el mismo mensaje dos veces (webhook y
  // respaldo). Se colapsan los repetidos consecutivos para que el hilo se lea
  // como la conversacion real.
  const unique: AnyJson[] = [];
  for (const row of filtered) {
    const prev = unique[unique.length - 1];
    const same = prev &&
      String(prev.direction ?? "") === String(row.direction ?? "") &&
      String(prev.platform_created_at ?? "") === String(row.platform_created_at ?? "") &&
      String(prev.message ?? "").trim() === String(row.message ?? "").trim();
    if (!same) unique.push(row);
  }
  const total = unique.length;
  const shown = unique.slice(-29);
  const skipped = Math.max(0, total - 29);
  if (shown.length === 0 && skipped === 0) return;
  const lines = shown.map((row) => historyLine(row, businessName));
  const entries: string[] = [];
  const plain: string[] = [];
  if (skipped > 0) {
    entries.push(`_${skipped} mensajes anteriores no se muestran (${total} en total)._`);
    plain.push(`${skipped} mensajes anteriores no se muestran (${total} en total).`);
  }
  for (const line of lines) {
    entries.push(line.rich);
    plain.push(line.plain);
  }
  const fallback = plain.join("\n").slice(0, 3900);
  let batch: AnyJson[] = [];
  for (const entry of entries) {
    for (const block of slackSections(entry)) {
      if (batch.length >= 45) {
        await slackCall("chat.postMessage", { channel, thread_ts: threadTs, text: fallback, blocks: batch });
        batch = [];
      }
      batch.push(block);
    }
  }
  if (batch.length > 0) {
    await slackCall("chat.postMessage", { channel, thread_ts: threadTs, text: fallback, blocks: batch });
  }
}

async function readThread(conversationKey: string): Promise<string | null> {
  const rows = await db(
    `link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(conversationKey)}&select=thread_ts`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || !row.thread_ts || row.thread_ts === "pending") return null;
  return String(row.thread_ts);
}

async function setThread(
  conversationKey: string,
  threadTs: string,
  businessId: string,
  businessName: string,
  accountId: string,
): Promise<void> {
  await db(`link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(conversationKey)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      thread_ts: threadTs,
      business_id: businessId,
      business_name: businessName,
      account_id: accountId || null,
    }),
  });
}

async function releaseThread(conversationKey: string): Promise<void> {
  await db(`link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(conversationKey)}`, {
    method: "DELETE",
    headers: { Prefer: "return=minimal" },
  }).catch(() => null);
}

async function claimEvent(eventId: string): Promise<boolean> {
  const rows = await db("link_rrss_slack_events", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify([{ event_id: eventId }]),
  });
  return Array.isArray(rows) && rows.length > 0;
}

async function eventFingerprint(input: {
  accountId: string;
  conversationKey: string;
  sentAt: string;
  direction: string;
  text: string;
  attachments: any;
}): Promise<string> {
  const files = Array.isArray(input.attachments)
    ? input.attachments.map((item: any) => String(item?.id ?? item?.url ?? item?.name ?? "")).join(",")
    : "";
  const raw = [
    input.accountId,
    input.conversationKey,
    input.sentAt,
    input.direction,
    String(input.text ?? "").trim(),
    files,
  ].join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return "fp:" + hex.slice(0, 40);
}


async function dropEvent(eventId: string): Promise<void> {
  await db(`link_rrss_slack_events?event_id=eq.${encodeURIComponent(eventId)}`, {
    method: "DELETE",
    headers: { Prefer: "return=minimal" },
  }).catch(() => null);
}

async function channelForBusiness(businessId: string): Promise<string | null> {
  const rows = await db(
    `link_rrss_slack_channels?business_id=eq.${encodeURIComponent(businessId)}&select=channel`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  return row && row.channel ? String(row.channel) : null;
}

async function publishToSlack(body: string): Promise<void> {
  let channel = env("SLACK_CHANNEL_ID");
  if (!channel) return;
  let event: AnyJson;
  try {
    event = JSON.parse(body);
  } catch {
    return;
  }
  const type = String((event && event.event) || "");
  if (type !== "message.received" && type !== "message.sent") return;
  const message = (event && event.message) || {};
  const direction = String(message.direction || "");
  if (type === "message.received" && direction !== "incoming") return;
  if (type === "message.sent" && direction !== "outgoing") return;

  const eventId = String((event && event.id) || "");
  const account = (event && event.account) || {};
  const accountId = String(account.accountId || account.id || "");
  const conversation = (event && event.conversation) || {};
  const conversationKey = String(conversation.id || message.conversationId || "");
  if (!eventId || !accountId || !conversationKey) return;

  const business = await resolveBusiness(accountId);
  if (!business) return;
  const overrideChannel = await channelForBusiness(business.id);
  if (overrideChannel) channel = overrideChannel;
  // Reclamo atomico por huella estable. El cron y el webhook pueden traer el
  // mismo mensaje con ids distintos; la huella (cuenta + conversacion + hora +
  // direccion + texto/adjuntos) hace que solo uno lo publique.
  const fingerprint = await eventFingerprint({
    accountId,
    conversationKey,
    sentAt: String(message.sentAt || ""),
    direction,
    text: String(message.text || ""),
    attachments: message.attachments,
  });
  // Un mismo mensaje guardado puede tener dos ids (el de la API y el wamid del
  // webhook). Se buscan los hermanos por hora y texto para no republicar algo
  // que ya se publico con el otro id.
  const plainText = String(message.text || "");
  const twinRows = await db(
    `link_rrss_messages?platform_created_at=eq.${encodeURIComponent(String(message.sentAt || ""))}&select=external_message_id,message`,
  ).catch(() => null);
  const twinKeys = (Array.isArray(twinRows) ? twinRows : [])
    .filter((row: any) => String(row.message ?? "") === plainText)
    .map((row: any) => "msg:" + String(row.external_message_id ?? ""));
  const candidateKeys = [
    fingerprint,
    "msg:" + String(message.id || ""),
    eventId,
    ...twinKeys,
  ].filter((key, index, all) => Boolean(key) && key.length > 4 && all.indexOf(key) === index);
  for (const key of candidateKeys) {
    const seen = await db(
      `link_rrss_slack_events?event_id=eq.${encodeURIComponent(key)}&select=event_id`,
    ).catch(() => null);
    if (Array.isArray(seen) && seen.length > 0) return;
  }
  if (!(await claimEvent(fingerprint))) return;

  let claimedHeader = false;
  try {
    const platform = String(message.platform || account.platform || "");
    const sender = message.sender || {};
    const contactName = String(conversation.participantName || conversation.contactName || sender.name || "Cliente");
    const handle = String(sender.username || conversation.participantUsername || "").replace(/^@/, "");
    const phone = String(sender.phoneNumber || (platform === "whatsapp" ? conversation.participantId || sender.id || "" : ""));
    const when = santiagoTime(String(message.sentAt || event.timestamp || ""));
    const text = slackMarkup(String(message.text || "").trim());
    const files = attachmentNote(message.attachments);
    const bodyText = [text, files ? `_(${files})_` : ""].filter(Boolean).join("\n") || "_(sin texto)_";

    let threadTs = await readThread(conversationKey);
    if (!threadTs) {
      claimedHeader = await claimThread(conversationKey, channel, accountId);
      if (claimedHeader) {
        const firstAskRaw = text || `${attachmentKindLabel(message.attachments)} sin texto`;
        const firstAsk = firstAskRaw.length > 1500 ? `${firstAskRaw.slice(0, 1500)}…` : firstAskRaw;
        const contactLine = [
          phone ? escapeSlack(phone) : "sin dato",
          handle ? `@${escapeSlack(handle)}` : "sin dato",
          "sin correo",
        ].join(" · ");
        const headerLines = [
          `#${escapeSlack(business.name)}`,
          networkLabel(platform),
          escapeSlack(contactName),
          `Contacto: ${contactLine}`,
          `Primera consulta: "${escapeSlack(firstAsk)}"`,
        ];
        // La mencion suena solo en el canal principal. En los canales de
        // negocios cerrados no se menciona a nadie.
        if (channel === env("SLACK_CHANNEL_ID")) headerLines.push("<@U0CSJB4T71P>");
        const posted = await slackCall("chat.postMessage", {
          channel,
          text: `#${business.name} · ${networkLabel(platform)} · ${contactName}`,
          blocks: [{ type: "section", text: { type: "mrkdwn", text: headerLines.join("\n") } }],
        });
        threadTs = String(posted.ts || "");
        if (!threadTs) throw new Error("slack_header_no_ts");
        await setThread(conversationKey, threadTs, business.id, business.name, accountId);
        claimedHeader = false;
        // El hilo abre con el historial completo de la conversacion.
        await postHistory(channel, threadTs, conversationKey, message, business.name).catch((error) => {
          console.error("slack_history_failed", String(error));
        });
      } else {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          threadTs = await readThread(conversationKey);
          if (threadTs) break;
        }
      }
    }

    const ours = type === "message.sent";
    const who = ours ? "Nosotros" : "Cliente";
    const icon = ours ? ":outbox_tray:" : ":inbox_tray:";
    const via = ours && message.sentVia ? ` · ${escapeSlack(String(message.sentVia))}` : "";
    // El negocio va primero en cada mensaje del hilo: la notificacion y la
    // vista previa toman el ultimo mensaje, y sin el nombre se pierde de que
    // negocio es la conversacion.
    const biz = escapeSlack(business.name);
    const line = `${icon} *${biz}* · *${escapeSlack(who)}*${via} · ${when}\n${escapeSlack(bodyText)}`;
    const payload: AnyJson = {
      channel,
      // El respaldo `text` es lo que Slack usa en la notificacion, en la vista
      // previa del canal y en el resumen del hilo: va completo, sin recortar.
      text: `${business.name} · ${who} · ${when}: ${bodyText}`.slice(0, 3900),
      blocks: slackSections(line),
    };
    if (threadTs) {
      payload.thread_ts = threadTs;
      // Lo nuevo de un hilo viejo tambien tiene que verse en la linea principal
      // del canal; solo se difunden los mensajes del cliente.
      if (!ours) payload.reply_broadcast = true;
    }
    await slackCall("chat.postMessage", payload);

    // Resumen para el equipo: LAMA atiende a cualquier hora, asi que el aviso
    // no depende del reloj. Sale con el primer mensaje del cliente en el dia,
    // en el mismo hilo, para que nadie tenga que revisar el canal. Si cae fuera
    // del horario de referencia (cuando hay gente) se dice, como dato y no como
    // corte. Al cliente no se le manda nada.
    if (!ours && threadTs) {
      const bounds = attentionBounds();
      const clock = localClock(new Date());
      const claimedNotice = await claimEvent(`resumen:${conversationKey}:${clock.day}`).catch(() => false);
      if (claimedNotice) {
        const ask = String(text || bodyText).replace(/\s+/g, " ").trim().slice(0, 300);
        const contactLine = phone ? ` (${phone})` : "";
        const reference = clock.minutes < bounds.start || clock.minutes >= bounds.end
          ? ` · fuera del horario de referencia ${bounds.label} (${ATTENTION_TZ})`
          : "";
        const notice = [
          `:pushpin: *Resumen para el equipo* · ${clock.label}${reference}`,
          `Escribe *${contactName}*${contactLine} y pide: "${ask}"`,
          "_Al cliente no se le respondió nada; este aviso es solo para el equipo._",
        ].join("\n");
        await slackCall("chat.postMessage", { channel, thread_ts: threadTs, text: notice }).catch(() => null);
      }
    }
  } catch (error) {
    if (claimedHeader) await releaseThread(conversationKey);
    if (fingerprint) await dropEvent(fingerprint);
    throw error;
  }
}


// ---------------------------------------------------------------------------
// Respaldo por revision periodica.
//
// El webhook de Zernio no siempre dispara. Un cron de Supabase llama a esta
// misma funcion cada 2 minutos con la cabecera x-poll-key (la clave vive en
// Supabase Vault). El respaldo revisa la bandeja de Zernio de las cuentas
// registradas y reenvia cada mensaje nuevo como evento firmado al mismo
// camino: guardar en LINK RRSS y publicar en el hilo de #recepcion.
//
// Dedupe compartido: la llave es la huella del mensaje (cuenta + conversacion
// + hora + direccion + texto/adjuntos) en public.link_rrss_slack_events,
// reclamada de forma atomica por el webhook y por el respaldo. Un mensaje no
// se publica dos veces por ninguna de las dos vias.
// ---------------------------------------------------------------------------

const ZERNIO_API = "https://zernio.com/api/v1";
const POLL_LOOKBACK_HOURS = 3;
const POLL_CONVERSATION_LIMIT = 40;
const POLL_MESSAGE_LIMIT = 20;
const POLL_CONVERSATION_MAX_PAGES = 5;

async function rpc(name: string, args: AnyJson): Promise<any> {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("rpc_env_missing");
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`rpc_${name}_${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function secretById(id: string): Promise<string> {
  if (!id) return "";
  const value = await rpc("link_rrss_read_secret", { p_secret_id: id });
  return typeof value === "string" ? value : "";
}

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(signature)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function zernio(path: string, apiKey: string): Promise<any> {
  const response = await fetch(`${ZERNIO_API}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  if (response.status === 429) throw new Error("zernio_rate_limited");
  if (!response.ok) throw new Error(`zernio_${response.status}`);
  return text ? JSON.parse(text) : null;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Acuse automatico al cliente cuando un mensaje lleva un rato sin respuesta de
// una persona. APAGADO por defecto: solo corre si LAMA_AUTOACK_ENABLED es "on".
// El texto y la espera viven en secretos (LAMA_AUTOACK_TEXT, LAMA_AUTOACK_
// MINUTES) para poder cambiarlos sin tocar codigo y para que Gonzalo apruebe
// las palabras antes de que salgan.
// ---------------------------------------------------------------------------

async function runAutoAck(): Promise<void> {
  if (String(env("LAMA_AUTOACK_ENABLED") ?? "off").trim().toLowerCase() !== "on") return;
  const minutes = Number(String(env("LAMA_AUTOACK_MINUTES") ?? "10").trim());
  const text = String(env("LAMA_AUTOACK_TEXT") ?? "").trim();
  if (!text || !Number.isFinite(minutes) || minutes <= 0) return;
  const cutoff = new Date(Date.now() - minutes * 60000).toISOString();
  const rows = await db(
    `link_rrss_conversations?last_message_at=lt.${encodeURIComponent(cutoff)}&select=id,external_conversation_id&order=last_message_at.desc&limit=20`,
  );
  for (const conv of Array.isArray(rows) ? rows : []) {
    const lastRows = await db(
      `link_rrss_messages?conversation_id=eq.${encodeURIComponent(String(conv.id))}&select=direction,platform_created_at&order=platform_created_at.desc&limit=1`,
    );
    const last = Array.isArray(lastRows) ? lastRows[0] : null;
    if (!last || String(last.direction) !== "incoming") continue;
    if (String(last.platform_created_at) >= cutoff) continue;
    // Una sola vez por conversacion, no por mensaje.
    const claimed = await claimEvent(`ack:${conv.id}`).catch(() => false);
    if (!claimed) continue;
    try {
      await sendToZernio(String(conv.external_conversation_id), text);
    } catch (error) {
      // Sin reintentos en circulo: la marca ya quedo puesta y se avisa en el
      // hilo una vez, para que una persona lo tome.
      console.error("autoack_failed", String((error as Error).message));
      const thread = await db(
        `link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(String(conv.external_conversation_id))}&select=channel,thread_ts`,
      ).catch(() => null);
      const row = Array.isArray(thread) ? thread[0] : null;
      if (row && row.channel && row.thread_ts && String(row.thread_ts) !== "pending") {
        const raw = String((error as Error).message).slice(0, 140);
        await slackCall("chat.postMessage", {
          channel: String(row.channel),
          thread_ts: String(row.thread_ts),
          text: `:warning: El acuse automático no salió · ${raw}. No se reintenta solo.`,
        }).catch(() => null);
      }
    }
  }
}

async function runPoll(req: Request): Promise<Response> {
  const started = Date.now();
  try {
    const config = await db("link_rrss_poll_config?select=name,secret_id");
    const byName = new Map<string, string>(
      (Array.isArray(config) ? config : []).map((row: any) => [String(row.name), String(row.secret_id)]),
    );
    const pollKeyId = byName.get("poll_key") ?? "";
    const signingId = byName.get("webhook_signing") ?? "";
    if (!pollKeyId || !signingId) return jsonResponse({ error: "poll_config_missing" }, 500);

    const expected = await secretById(pollKeyId);
    if (!expected) return jsonResponse({ error: "poll_key_missing" }, 500);
    if ((req.headers.get("x-poll-key") ?? "") !== expected) return jsonResponse({ error: "unauthorized" }, 401);

    const signing = await secretById(signingId);
    if (!signing) return jsonResponse({ error: "signing_secret_missing" }, 500);

    const sinceIso = new Date(Date.now() - POLL_LOOKBACK_HOURS * 3600 * 1000).toISOString();
    const sources = await db("link_rrss_sources?provider=eq.zernio&select=id,label,vault_secret_id,status");
    const accounts = await db("link_rrss_accounts?select=source_id,external_account_id,platform,username");
    const webhookUrl = `${env("SUPABASE_URL")}/functions/v1/link-rrss-zernio-webhook`;

    const forwarded: AnyJson[] = [];
    const errors: string[] = [];
    let scanned = 0;
    let skipped = 0;

    for (const source of Array.isArray(sources) ? sources : []) {
      const sourceStatus = String(source.status ?? "").toLowerCase();
      if (sourceStatus === "error" || sourceStatus === "disabled") continue;
      const sourceAccounts = (Array.isArray(accounts) ? accounts : []).filter(
        (account: any) => String(account.source_id) === String(source.id),
      );
      if (sourceAccounts.length === 0) continue;
      let apiKey = "";
      try {
        apiKey = await secretById(String(source.vault_secret_id ?? ""));
      } catch (error) {
        errors.push(`secret_${source.label}:${(error as Error).message}`);
        continue;
      }
      if (!apiKey) continue;

      for (const account of sourceAccounts) {
        const accountId = String(account.external_account_id ?? "");
        if (!accountId) continue;
        const conversationList: any[] = [];
        let cursor = "";
        let pages = 0;
        while (pages < POLL_CONVERSATION_MAX_PAGES) {
          const pagePath = `/inbox/conversations?accountId=${encodeURIComponent(accountId)}&limit=${POLL_CONVERSATION_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
          let page: any = null;
          for (let attempt = 0; attempt < 2 && !page; attempt += 1) {
            try {
              page = await zernio(pagePath, apiKey);
            } catch (error) {
              if (attempt === 1) errors.push(`conversations_${accountId}:${(error as Error).message}`);
            }
          }
          if (!page) break;
          const pageList = Array.isArray(page?.data) ? page.data : [];
          conversationList.push(...pageList);
          pages += 1;
          const oldest = pageList.length
            ? String(pageList[pageList.length - 1]?.updatedTime ?? pageList[pageList.length - 1]?.updatedAt ?? "")
            : "";
          cursor = String(page?.pagination?.nextCursor ?? "");
          if (!page?.pagination?.hasMore || !cursor) break;
          if (oldest && oldest < sinceIso) break;
        }
        for (const conversation of conversationList) {
          const conversationId = String(conversation.id ?? "");
          if (!conversationId) continue;
          const updated = String(conversation.updatedTime ?? conversation.updatedAt ?? "");
          if (updated && updated < sinceIso) continue;
          let messages: any;
          try {
            messages = await zernio(
              `/inbox/conversations/${encodeURIComponent(conversationId)}/messages?accountId=${encodeURIComponent(accountId)}&sortOrder=desc&limit=${POLL_MESSAGE_LIMIT}`,
              apiKey,
            );
          } catch (error) {
            errors.push(`messages_${conversationId}:${(error as Error).message}`);
            continue;
          }
          const messageList = Array.isArray(messages?.data)
            ? messages.data
            : Array.isArray(messages?.messages)
              ? messages.messages
              : [];
          for (const message of messageList) {
            scanned += 1;
            const messageId = String(message.id ?? "");
            const sentAt = String(message.sentAt ?? "");
            const direction = String(message.direction ?? "");
            if (!messageId) continue;
            if (sentAt && sentAt < sinceIso) continue;
            if (direction !== "incoming" && direction !== "outgoing") continue;
            // Respaldo conservador: si el webhook ya guardo este mensaje (hay fila
            // con el id del mensaje), no se reenvia. El respaldo solo cubre lo que
            // el webhook no recibio.
            const storedByWebhook = await db(
              `link_rrss_messages?external_message_id=eq.${encodeURIComponent(messageId)}&select=id`,
            ).catch(() => null);
            if (Array.isArray(storedByWebhook) && storedByWebhook.length > 0) {
              skipped += 1;
              continue;
            }

            const already = await db(
              `link_rrss_slack_events?event_id=eq.${encodeURIComponent("msg:" + messageId)}&select=event_id`,
            );
            if (Array.isArray(already) && already.length > 0) {
              skipped += 1;
              continue;
            }

            const eventName = direction === "incoming" ? "message.received" : "message.sent";
            const event = {
              id: messageId,
              event: eventName,
              timestamp: new Date().toISOString(),
              test: false,
              message: {
                id: messageId,
                conversationId,
                platform: String(message.platform ?? conversation.platform ?? account.platform ?? ""),
                platformMessageId: String(message.platformMessageId ?? messageId),
                direction,
                text: message.message ?? message.text ?? null,
                attachments: Array.isArray(message.attachments) ? message.attachments : [],
                sender: message.sender ?? {
                  id: conversation.participantId ?? null,
                  name: conversation.participantName ?? null,
                  username: conversation.participantUsername ?? null,
                  phoneNumber: null,
                },
                sentAt: sentAt || new Date().toISOString(),
                sentVia: message.sentVia ?? null,
                isRead: Boolean(message.isRead),
              },
              conversation: {
                id: conversationId,
                platformConversationId: String(conversation.platformConversationId ?? conversationId),
                status: String(conversation.status ?? "active"),
              },
              account: {
                id: accountId,
                platform: String(account.platform ?? conversation.platform ?? ""),
                username: String(account.username ?? ""),
              },
              profiles: [],
            };
            const body = JSON.stringify(event);
            const signature = await hmacHex(signing, body);
            try {
              const response = await fetch(webhookUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-zernio-signature": signature },
                body,
                signal: AbortSignal.timeout(8000),
              });
              forwarded.push({ messageId, event: eventName, status: response.status });
            } catch (error) {
              errors.push(`forward_${messageId}:${(error as Error).message}`);
            }
          }
        }
      }
    }

    await runAutoAck().catch(() => null);

    return jsonResponse({
      ok: errors.length === 0,
      scanned,
      forwarded: forwarded.length,
      skipped,
      errors,
      detail: forwarded.slice(0, 20),
      ms: Date.now() - started,
    });
  } catch (error) {
    return jsonResponse({ error: (error as Error).message }, 500);
  }
}


// ---------------------------------------------------------------------------
// Camino de vuelta: lo que se responde en el hilo de #recepcion sale por la
// red del cliente (WhatsApp o Instagram DM) a traves de Zernio.
//
// Slack manda el evento con x-slack-signature; se verifica con el secreto de
// firma que vive en Vault. Solo se atienden respuestas dentro de un hilo de
// recepcion, nunca mensajes de bots ni el mensaje padre del hilo. Cada ts de
// Slack se marca en link_rrss_slack_outbound para no reenviar dos veces.
// ---------------------------------------------------------------------------

async function slackSigningSecret(): Promise<string> {
  const config = await db("link_rrss_poll_config?name=eq.slack_signing&select=secret_id");
  const row = Array.isArray(config) ? config[0] : null;
  if (!row || !row.secret_id) return "";
  return await secretById(String(row.secret_id));
}

async function verifySlack(req: Request, rawBody: string): Promise<boolean> {
  const secret = await slackSigningSecret();
  if (!secret) return false;
  const timestamp = req.headers.get("x-slack-request-timestamp") ?? "";
  const signature = req.headers.get("x-slack-signature") ?? "";
  if (!timestamp || !signature) return false;
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > 300) return false;
  const expected = "v0=" + (await hmacHex(secret, `v0:${timestamp}:${rawBody}`));
  return expected === signature;
}

async function claimSlackReply(slackTs: string): Promise<boolean> {
  const rows = await db("link_rrss_slack_outbound", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify([{ slack_ts: slackTs }]),
  });
  return Array.isArray(rows) && rows.length > 0;
}

async function sendToZernio(conversationKey: string, text: string): Promise<void> {
  const threads = await db(
    `link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(conversationKey)}&select=conversation_key,account_id,channel`,
  );
  const thread = Array.isArray(threads) ? threads[0] : null;
  if (!thread) throw new Error("thread_unknown");
  const accounts = await db(
    `link_rrss_accounts?external_account_id=eq.${encodeURIComponent(String(thread.account_id ?? ""))}&select=id,source_id`,
  );
  const account = Array.isArray(accounts) ? accounts[0] : null;
  if (!account) throw new Error("account_unknown");
  const sources = await db(`link_rrss_sources?id=eq.${account.source_id}&select=vault_secret_id`);
  const source = Array.isArray(sources) ? sources[0] : null;
  if (!source) throw new Error("source_unknown");
  const apiKey = await secretById(String(source.vault_secret_id ?? ""));
  if (!apiKey) throw new Error("zernio_key_missing");

  const response = await fetch(
    `${ZERNIO_API}/inbox/conversations/${encodeURIComponent(conversationKey)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `slack-${conversationKey}-${Date.now()}`,
      },
      body: JSON.stringify({ accountId: String(thread.account_id ?? ""), message: text }),
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`zernio_send_${response.status}_${detail.slice(0, 160)}`);
  }
}

async function slackContext(conversationKey: string): Promise<string> {
  const threads = await db(
    `link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(conversationKey)}&select=business_name,account_id`,
  );
  const thread = Array.isArray(threads) ? threads[0] : null;
  const rows = await db(
    `link_rrss_messages?raw->>conversationId=eq.${encodeURIComponent(conversationKey)}&select=message,direction,sender_name,platform_created_at&order=platform_created_at.desc&limit=10`,
  );
  const list = Array.isArray(rows) ? rows.slice().reverse() : [];
  const lines: string[] = [];
  lines.push(`*Negocio:* ${thread ? thread.business_name || "sin dato" : "sin dato"}`);
  lines.push(`*Conversación:* \`${conversationKey}\``);
  if (list.length === 0) {
    lines.push("_Sin mensajes guardados de esta conversación._");
  } else {
    lines.push("*Últimos mensajes:*");
    for (const row of list) {
      const who = String(row.direction) === "outgoing" ? "Nosotros" : "Cliente";
      const when = String(row.platform_created_at ?? "").replace("T", " ").slice(0, 16);
      const text = String(row.message ?? "").replace(/\s+/g, " ").slice(0, 220);
      lines.push(`• ${who} · ${when}: ${text || "(sin texto)"}`);
    }
  }
  return lines.join("\n").slice(0, 2800);
}

async function openReplyModal(triggerId: string, conversationKey: string, channel: string, threadTs: string): Promise<void> {
  const context = await slackContext(conversationKey);
  await slackCall("views.open", {
    trigger_id: triggerId,
    view: {
      type: "modal",
      callback_id: "reply_client_submit",
      private_metadata: JSON.stringify({ conversation_key: conversationKey, channel, thread_ts: threadTs }),
      title: { type: "plain_text", text: "Responder al cliente" },
      submit: { type: "plain_text", text: "Enviar" },
      close: { type: "plain_text", text: "Cancelar" },
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: context } },
        {
          type: "input",
          block_id: "reply",
          label: { type: "plain_text", text: "Mensaje que sale por la red del cliente" },
          element: { type: "plain_text_input", action_id: "text", multiline: true },
        },
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// Respuesta desde el hilo de Slack con la regla "cliente:".
//
// Solo sale al cliente lo que una persona del workspace escriba en un hilo de
// recepcion empezando con "cliente:". Todo lo demas del hilo es conversacion
// interna y no se envia. Nunca se reenvian mensajes de bots, ni del propio
// LINK, ni lo que llega del cliente o de un webhook: solo eventos de mensaje
// escritos por personas.
//
// Antes de enviar se revisa la ventana de 24 horas de Meta: si el cliente no
// escribio en las ultimas 24 horas el envio va a fallar, asi que no se intenta
// y se deja la razon en el hilo.
// ---------------------------------------------------------------------------

const WINDOW_HOURS = 24;

function slackOk(): Response {
  return new Response(null, { status: 200 });
}

async function noteInThread(channel: string, threadTs: string, text: string): Promise<void> {
  await slackCall("chat.postMessage", { channel, thread_ts: threadTs, text }).catch(() => null);
}

async function lastInboundAt(conversationKey: string): Promise<Date | null> {
  const convs = await db(
    `link_rrss_conversations?external_conversation_id=eq.${encodeURIComponent(conversationKey)}&select=id&order=last_seen_at.desc&limit=1`,
  );
  const conv = Array.isArray(convs) ? convs[0] : null;
  if (!conv || !conv.id) return null;
  const rows = await db(
    `link_rrss_messages?conversation_id=eq.${encodeURIComponent(String(conv.id))}&direction=eq.incoming&select=platform_created_at&order=platform_created_at.desc&limit=1`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || !row.platform_created_at) return null;
  const when = new Date(String(row.platform_created_at));
  return Number.isNaN(when.getTime()) ? null : when;
}

async function handleSlackEvent(payload: AnyJson): Promise<Response> {
  const event = payload.event ?? {};
  console.log("slack_event " + JSON.stringify({
    type: payload.type,
    et: event.type ?? null,
    sub: event.subtype ?? null,
    bot: event.bot_id ?? null,
    app: event.app_id ?? null,
    ch: event.channel ?? null,
    th: event.thread_ts ?? null,
    ts: event.ts ?? null,
    text: String(event.text ?? "").slice(0, 40),
  }));
  if (event.type !== "message") return slackOk();
  // Bots, apps, mensajes editados o de sistema quedan fuera.
  if (event.bot_id || event.app_id || event.subtype) return slackOk();
  const channel = String(event.channel ?? "");
  const threadTs = String(event.thread_ts ?? "");
  const ts = String(event.ts ?? "");
  if (!channel || !threadTs || !ts || threadTs === ts) return slackOk();
  const text = String(event.text ?? "");
  const match = text.match(/^\s*cliente\s*:\s*([\s\S]*)$/i);
  // Sin la palabra "cliente:" el mensaje es conversacion interna: no sale.
  if (!match) return slackOk();
  const body = match[1].replace(/\r/g, "").trim();

  const work = (async () => {
    const threads = await db(
      `link_rrss_slack_threads?thread_ts=eq.${encodeURIComponent(threadTs)}&select=conversation_key,business_name`,
    );
    const thread = Array.isArray(threads) ? threads[0] : null;
    if (!thread || !thread.conversation_key) return;
    const conversationKey = String(thread.conversation_key);
    console.log("slack_reply " + JSON.stringify({ conversationKey, len: body.length }));
    if (!body) {
      await noteInThread(channel, threadTs, ':warning: No se envió nada: después de "cliente:" el mensaje está vacío.');
      return;
    }
    // Un mismo mensaje de Slack sale una sola vez, aunque Slack reintente.
    if (!(await claimSlackReply("ts:" + channel + ":" + ts))) return;
    const last = await lastInboundAt(conversationKey).catch(() => null);
    if (!last) {
      await noteInThread(
        channel,
        threadTs,
        ":warning: No se envió: no hay registro del último mensaje del cliente para revisar la ventana de 24 horas de Meta.",
      );
      return;
    }
    const hours = (Date.now() - last.getTime()) / 3600000;
    if (hours >= WINDOW_HOURS) {
      await noteInThread(
        channel,
        threadTs,
        `:warning: No se envió: el cliente escribió hace ${Math.floor(hours)} horas y la ventana de 24 horas de Meta está cerrada. Solo se puede responder con una plantilla aprobada desde WhatsApp.`,
      );
      return;
    }
    try {
      await sendToZernio(conversationKey, body);
      const when = new Date().toLocaleString("es-CL", { timeZone: "America/Santiago" });
      await noteInThread(channel, threadTs, `:white_check_mark: Enviado al cliente · ${when}`);
    } catch (error) {
      const raw = String((error as Error).message);
      let why = raw.slice(0, 160);
      if (raw.includes("131031")) why = "Meta rechazó el envío (131031, cuenta de WhatsApp Business bloqueada)";
      else if (raw.includes("zernio_rate_limited") || raw.includes("_429")) why = "límite de envío de WhatsApp alcanzado, reintentar en unos minutos";
      await noteInThread(channel, threadTs, `:x: No salió · ${why}. No se reintenta solo; revisar y volver a escribir con "cliente:".`);
    }
  })();

  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime && typeof runtime.waitUntil === "function") runtime.waitUntil(work);
  else await work;
  return slackOk();
}

async function handleSlack(req: Request): Promise<Response> {
  const rawBody = await req.text();
  if (!(await verifySlack(req, rawBody))) return new Response(null, { status: 401 });

  const isForm = (req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded");
  let jsonPayload: AnyJson | null = null;
  if (!isForm) {
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed && (parsed.type === "shortcut" || parsed.type === "message_action" || parsed.type === "view_submission")) {
        jsonPayload = parsed;
      }
    } catch {
      jsonPayload = null;
    }
  }
  if (isForm || jsonPayload) {
    const params = isForm ? new URLSearchParams(rawBody) : null;
    const payloadRaw = params ? params.get("payload") : JSON.stringify(jsonPayload);
    if (!payloadRaw) return new Response(null, { status: 400 });
    let payload: AnyJson = {};
    try {
      payload = JSON.parse(payloadRaw);
    } catch {
      return new Response(null, { status: 400 });
    }

    if (payload.type === "shortcut" || payload.type === "message_action") {
      const message = payload.message ?? {};
      const channel = String(payload.channel?.id ?? message.channel ?? "");
      const threadTs = String(message.thread_ts ?? message.ts ?? "");
      const triggerId = String(payload.trigger_id ?? "");
      let result = "ok";
      try {
        const threads = await db(
          `link_rrss_slack_threads?thread_ts=eq.${encodeURIComponent(threadTs)}&select=conversation_key`,
        );
        const thread = Array.isArray(threads) ? threads[0] : null;
        if (!thread) {
          result = "thread_unknown";
        } else {
          await openReplyModal(triggerId, String(thread.conversation_key), channel, threadTs);
        }
      } catch (error) {
        result = `modal_failed: ${String((error as Error).message).slice(0, 140)}`;
        console.error("slack_shortcut_failed", String(error));
      }
      return new Response(JSON.stringify({ ok: true, stage: "shortcut", result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (payload.type === "view_submission") {
      const view = payload.view ?? {};
      const meta = (() => {
        try {
          return JSON.parse(String(view.private_metadata ?? "{}"));
        } catch {
          return {};
        }
      })();
      const text = String(view.state?.values?.reply?.text?.value ?? "").trim();
      const work = (async () => {
        const channel = String(meta.channel ?? "");
        const threadTs = String(meta.thread_ts ?? "");
        const conversationKey = String(meta.conversation_key ?? "");
        let status = "enviado";
        try {
          if (meta.dry_run === true) {
            status = "modo seco: no se envio a Zernio";
          } else {
            await sendToZernio(conversationKey, text);
          }
        } catch (error) {
          const raw = String((error as Error).message);
          if (raw.includes("131031")) {
            status = "NO entregado · Meta rechazó el envío (131031, cuenta de WhatsApp Business bloqueada). El atajo funcionó; el bloqueo es de Meta.";
          } else if (raw.includes("zernio_rate_limited") || raw.includes("_429")) {
            status = "NO entregado · límite de envío de WhatsApp alcanzado, reintentar en unos minutos.";
          } else {
            status = `NO entregado · ${raw.slice(0, 140)}`;
          }
          console.error("slack_reply_failed", raw);
        }
        if (channel && threadTs) {
          const when = new Date().toLocaleString("es-CL", { timeZone: "America/Santiago" });
          await slackCall("chat.postMessage", {
            channel,
            thread_ts: threadTs,
            text: `Respuesta al cliente: ${status} · ${when}` ,
          }).catch(() => null);
        }
      })();
      const runtime = (globalThis as any).EdgeRuntime;
      if (runtime && typeof runtime.waitUntil === "function") runtime.waitUntil(work);
      else await work;
      return new Response(JSON.stringify({ response_action: "clear" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(null, { status: 200 });
  }

  let payload: AnyJson = {};
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (payload.type === "url_verification") {
    return new Response(JSON.stringify({ challenge: payload.challenge }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  // Eventos de mensaje del hilo: aca vive la regla "cliente:".
  if (payload.type === "event_callback") return await handleSlackEvent(payload);
  return new Response(null, { status: 200 });
}

// ---------------------------------------------------------------------------
// Canal API de ChatbotX. Dos rutas nuevas, por camino y antes de las
// comprobaciones de cabecera, para no tocar nada de lo que ya funciona con
// Zernio.
//
//   /webhooks/chatbotx         callback de salida del canal API. Solo guarda
//                              cabeceras y cuerpo: la firma no esta documentada
//                              y primero hace falta ver un callback real.
//   /webhooks/chatbotx/notify  aviso de mensaje entrante desde un flujo de
//                              ChatbotX (nodo External API Request), protegido
//                              con un secreto compartido en la cabecera
//                              Authorization.
//
// Las dos responden 200 en seguida: ChatbotX corta el flujo si tarda.

function headerBag(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function storeChatbotXHook(kind: string, req: Request, body: string, note: string): Promise<void> {
  try {
    await db("link_rrss_chatbotx_hooks", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify([{ kind, headers: headerBag(req), body: body.slice(0, 262144), note }]),
    });
  } catch (error) {
    console.error("chatbotx_hook_store_failed", String(error));
  }
}

async function handleChatbotXCallback(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const body = await req.text().catch(() => "");
  await storeChatbotXHook("callback", req, body, "callback del canal API");
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// Un valor sirve si viene con contenido y sin la plantilla {{...}} sin
// sustituir. Lo que no sirve se omite en Slack: no se imprime la llave.
function usableValue(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (/\{\{[^}]*\}\}/.test(text)) return "";
  return text;
}

function chatbotxChannel(raw: string): string {
  const value = raw.toLowerCase();
  if (value.includes("whatsapp")) return "WhatsApp";
  if (value.includes("instagram")) return "Instagram DM";
  if (value.includes("messenger") || value.includes("facebook")) return "Messenger";
  if (value.includes("webchat") || value.includes("web")) return "Webchat";
  return raw;
}

// Aviso de mensaje entrante del canal API: se publica en Slack en lenguaje
// humano. El payload crudo queda solo en la tabla, para depurar.
async function publishChatbotXNotice(raw: string): Promise<void> {
  let data: AnyJson = {};
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  const channel = chatbotxChannel(usableValue(data.channel) || usableValue(data.user_channel) || usableValue(data.inbox_channel));
  const name = usableValue(data.name) || usableValue(data.full_name) || usableValue(data.contact_name);
  const contact = usableValue(data.contact_id) || usableValue(data.user_id) || usableValue(data.conversation_id);
  const text = usableValue(data.text) || usableValue(data.last_input) || usableValue(data.message);
  const at = usableValue(data.at) || usableValue(data.current_time) || usableValue(data.timestamp);
  const when = santiagoTime(at || new Date().toISOString());
  const business = usableValue(data.business) || usableValue(data.business_name) || env("CHATBOTX_BUSINESS") || "LAMA Travelers";
  const who = name || "Cliente";
  const via = channel ? ` · ${escapeSlack(channel)}` : "";
  const channelLabel = channel ? ` · ${channel}` : "";

  const channel_id = env("SLACK_CHANNEL_ID");
  if (!channel_id) return;

  const key = `chatbotx:${contact || who}`;
  let threadTs = await readThread(key);
  if (!threadTs) {
    const claimed = await claimThread(key, channel_id, "chatbotx");
    if (claimed) {
      const posted = await slackCall("chat.postMessage", {
        channel: channel_id,
        text: `${business}${channelLabel} · ${when}`,
        blocks: [sectionBlock(`*${escapeSlack(business)}*${via} · ${when}`)],
      });
      threadTs = String(posted.ts || "");
      if (!threadTs) throw new Error("slack_header_no_ts");
      await db(`link_rrss_slack_threads?conversation_key=eq.${encodeURIComponent(key)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ thread_ts: threadTs, business_name: business }),
      });
    } else {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        threadTs = await readThread(key);
        if (threadTs) break;
      }
    }
  }

  const body = `:inbox_tray: *${escapeSlack(business)}* · *${escapeSlack(who)}*${via} · ${when}\n${escapeSlack(text || "(sin texto)")}`;
  const payload: AnyJson = {
    channel: channel_id,
    text: `${business} · ${who}${channelLabel} · ${when}: ${text || "(sin texto)"}`.slice(0, 3900),
    blocks: slackSections(body),
  };
  if (threadTs) payload.thread_ts = threadTs;
  await slackCall("chat.postMessage", payload);
}

async function handleChatbotXNotify(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const expected = env("CHATBOTX_NOTIFY_SECRET");
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!expected || given !== expected) return new Response(null, { status: 401 });
  const body = await req.text().catch(() => "");
  await storeChatbotXHook("notify", req, body, "aviso de mensaje entrante");
  const task = publishChatbotXNotice(body).catch((error) => {
    console.error("chatbotx_publish_failed", String(error));
    return "error" as const;
  });
  const runtime = (globalThis as any).EdgeRuntime;
  const waitUntil = runtime && typeof runtime.waitUntil === "function"
    ? runtime.waitUntil.bind(runtime)
    : () => {};
  const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000));
  const outcome = await Promise.race([task, timeout]);
  if (outcome === "timeout") waitUntil(task);
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  const path = new URL(req.url).pathname;
  if (path.endsWith("/webhooks/chatbotx/notify")) return await handleChatbotXNotify(req);
  if (path.endsWith("/webhooks/chatbotx")) return await handleChatbotXCallback(req);
  if (req.method === "GET") {
    return new Response(JSON.stringify({ ok: true, function: "link-rrss-zernio-webhook" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (req.method !== "POST") return new Response(null, { status: 405 });
  if (req.headers.get("x-poll-key")) return await runPoll(req);
  if (req.headers.get("x-slack-signature")) return await handleSlack(req);
  const signature = req.headers.get("x-zernio-signature");
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return new Response(null, { status: 401 });
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const url = Deno.env.get("SUPABASE_URL");
  if (!key || !url) return new Response(null, { status: 503 });

  let body = "";
  let rpcStatus = 0;
  try {
    body = await req.text();
    if (new TextEncoder().encode(body).byteLength > 1048576) return new Response(null, { status: 413 });
    const result = await fetch(url + "/rest/v1/rpc/link_rrss_receive_zernio_webhook_v1", {
      method: "POST",
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_body: body, p_signature: signature }),
      signal: AbortSignal.timeout(3200),
    });
    if (!result.ok) return new Response(null, { status: 503 });
    rpcStatus = await result.json();
  } catch {
    return new Response(null, { status: 503 });
  }

  // 401 y 413 son rechazos duros de la base: no se publica nada.
  if (rpcStatus === 401 || rpcStatus === 413) return new Response(null, { status: rpcStatus });

  // 204 = guardado o repetido. 400 = la firma era valida pero el evento no se
  // guarda (message.sent, que el RPC solo acepta incoming). En ambos casos se
  // publica en Slack.
  const task = publishToSlack(body).catch((error) => {
    console.error("slack_publish_failed", String(error));
    return "error" as const;
  });
  const runtime = (globalThis as any).EdgeRuntime;
  const waitUntil = runtime && typeof runtime.waitUntil === "function"
    ? runtime.waitUntil.bind(runtime)
    : () => {};
  const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 4200));
  const outcome = await Promise.race([task, timeout]);
  if (outcome === "timeout") {
    waitUntil(task);
    return new Response(null, { status: 204 });
  }
  if (outcome === "error") return new Response(null, { status: 503 });
  return new Response(null, { status: 204 });
});
