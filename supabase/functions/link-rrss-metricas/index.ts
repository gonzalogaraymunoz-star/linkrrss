import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.0";
import { createSocial, connectedAccountRef, platformPostRef } from "npm:@opencoredev/social-sdk@0.6.0";
import { zernio } from "npm:@opencoredev/social-sdk@0.6.0/cloud/zernio";

// Función aislada de lectura de métricas con el Social SDK (@opencoredev/social-sdk)
// sobre el backend gestionado de Zernio.
//
// Reglas de esta función:
// - Solo lee. No publica, no responde, no toca cuentas.
// - No reemplaza ninguna llamada existente: link-rrss-zernio sigue igual.
// - Usa la misma credencial por negocio que ya vive en Supabase Vault
//   (link_rrss_sources.vault_secret_id -> link_rrss_read_secret).
// - Está detrás de la bandera LINK_RRSS_METRICS_SDK. Apagada = no hace nada.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json"
};

const FLAG_NAME = "LINK_RRSS_METRICS_SDK";
const FLAG_ON = new Set(["on", "true", "1", "yes"]);
const CANONICAL = [
  "impressions", "reach", "views", "likes", "comments", "shares",
  "saves", "clicks", "followers", "profile_views"
];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

function flagEnabled() {
  return FLAG_ON.has(String(Deno.env.get(FLAG_NAME) || "").trim().toLowerCase());
}

async function requireMember(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) throw Object.assign(new Error("Sesión LINK requerida."), { status: 401 });
  const userClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: auth } } }
  );
  const { data: ok, error } = await userClient.rpc("link_world_is_member");
  if (error || ok !== true) throw Object.assign(new Error("Miembro LINK requerido."), { status: 403 });
}

function adminClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

// Una clave por negocio: la fuente Zernio guarda el secreto en Vault y aquí solo
// se resuelve, igual que en link-rrss-zernio.
async function resolveSource(admin: any, body: any) {
  const sourceId = String(body.source_id || "").trim();
  const businessId = String(body.business_id || "").trim();
  const select = "id,profile_id,vault_secret_id,status,label,external_profile_id,metadata";

  let query = admin.from("link_rrss_sources").select(select);
  if (sourceId) {
    query = query.eq("id", sourceId);
  } else {
    if (!businessId) throw Object.assign(new Error("source_id o business_id obligatorio."), { status: 400 });
    const { data: profiles, error: profilesError } = await admin
      .from("link_rrss_profiles")
      .select("id")
      .eq("business_id", businessId);
    if (profilesError) throw Object.assign(new Error("Perfil RRSS no encontrado."), { status: 500 });
    const profileIds = (profiles || []).map((row: any) => row.id);
    if (!profileIds.length) throw Object.assign(new Error("El negocio no tiene perfil RRSS."), { status: 404 });
    query = query.in("profile_id", profileIds);
  }
  const { data: source, error } = await query.limit(1).maybeSingle();
  if (error || !source) throw Object.assign(new Error("Fuente Zernio no encontrada."), { status: 404 });
  if (!source.vault_secret_id) throw Object.assign(new Error("Fuente Zernio sin credencial."), { status: 404 });

  const { data: profile } = await admin
    .from("link_rrss_profiles")
    .select("id,business_id,status")
    .eq("id", source.profile_id)
    .maybeSingle();
  if (!profile?.business_id) throw Object.assign(new Error("Perfil RRSS no encontrado."), { status: 404 });

  const { data: secret, error: secretError } = await admin.rpc("link_rrss_read_secret", {
    p_secret_id: source.vault_secret_id
  });
  if (secretError || !secret) throw Object.assign(new Error("No se pudo abrir la credencial segura."), { status: 500 });

  return { source, profile, businessId: profile.business_id as string, apiKey: String(secret) };
}

function metricsToMap(metrics: readonly any[]) {
  const map: Record<string, number> = {};
  const extra: Record<string, number> = {};
  let measuredAt: string | null = null;
  for (const metric of metrics || []) {
    if (!measuredAt && metric?.measuredAt) measuredAt = String(metric.measuredAt);
    const value = Number(metric?.value);
    if (!Number.isFinite(value)) continue;
    const canonical = CANONICAL.includes(String(metric?.canonicalName))
      ? String(metric.canonicalName)
      : null;
    // Zernio devuelve "reposts" con el nombre canónico "shares"; no se pisa el
    // valor real de compartidos, el repetido queda en extra_metrics.
    if (canonical && map[canonical] === undefined) map[canonical] = value;
    else extra[String(metric?.name || "unknown")] = value;
  }
  return { metrics: map, extra_metrics: extra, measured_at: measuredAt };
}

function isFeedPost(post: any) {
  const url = String(post?.platformPostUrl || "");
  if (url.includes("/stories/")) return false;
  return String(post?.content || "").trim().length > 0;
}

// La única lectura de esta función: métricas de cuenta y de publicación.
async function readMetricsSdk(args: {
  apiKey: string;
  businessId: string;
  platform?: string;
  accountId?: string;
  postLimit: number;
  postMetricsLimit: number;
}) {
  const social = createSocial({ backend: zernio({ apiKey: args.apiKey }) });
  const authorization = { tenantId: args.businessId };
  const errors: { step: string; account_id?: string; message: string }[] = [];

  const listed = await social.accounts.list({ backend: "default", limit: 50, authorization });
  const accounts = (listed.items || []).filter((item: any) => {
    if (args.platform && item.ref.platform !== args.platform) return false;
    if (args.accountId && item.ref.accountId !== args.accountId) return false;
    return true;
  });

  const result: any = {
    accounts: [] as any[],
    posts: [] as any[],
    errors
  };

  for (const record of accounts) {
    const account = connectedAccountRef({
      backend: "default",
      platform: record.ref.platform,
      accountId: record.ref.accountId
    });
    const entry: any = {
      platform: record.ref.platform,
      account_id: record.ref.accountId,
      display_name: record.displayName || null,
      handle: record.handle || null,
      status: record.status || "unknown",
      metrics: {},
      extra_metrics: {},
      measured_at: null
    };

    try {
      const accountMetrics = await social.analytics.getAccountMetrics(account, { authorization });
      Object.assign(entry, metricsToMap(accountMetrics));
    } catch (error: any) {
      errors.push({
        step: "account_metrics",
        account_id: entry.account_id,
        message: `${error?.code || "error"}: ${error?.message || error}`
      });
    }

    try {
      const page = await social.posts.list(account, { limit: args.postLimit, authorization });
      const feed = (page.items || []).filter(isFeedPost).slice(0, args.postMetricsLimit);
      for (const post of feed) {
        const row: any = {
          account_id: entry.account_id,
          platform: entry.platform,
          post_id: String(post.platformPostId || post.backendPostId || ""),
          backend_post_id: post.backendPostId || null,
          url: post.platformPostUrl || null,
          published_at: post.publishedAt || null,
          status: post.status || null,
          text: String(post.content || "").slice(0, 160),
          metrics: {},
          extra_metrics: {},
          measured_at: null
        };
        try {
          const postRef = platformPostRef({
            backend: "default",
            platform: entry.platform,
            accountId: entry.account_id,
            postId: row.post_id
          });
          const postMetrics = await social.analytics.getPostMetrics(postRef, { authorization });
          Object.assign(row, metricsToMap(postMetrics));
        } catch (error: any) {
          errors.push({
            step: "post_metrics",
            account_id: entry.account_id,
            message: `${row.post_id}: ${error?.code || "error"}: ${error?.message || error}`
          });
        }
        result.posts.push(row);
      }
    } catch (error: any) {
      errors.push({
        step: "posts_list",
        account_id: entry.account_id,
        message: `${error?.code || "error"}: ${error?.message || error}`
      });
    }

    result.accounts.push(entry);
  }

  return result;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  // Bandera apagada: la función responde 501 y no toca nada. Es el interruptor
  // para dejarla sin efecto sin desplegar ni tocar el resto del aparato.
  if (!flagEnabled()) {
    return json({
      ok: false,
      error: "metrics_sdk_disabled",
      detail: `La lectura de métricas con el Social SDK está apagada (${FLAG_NAME} no está en on).`
    }, 501);
  }

  try {
    const body = await req.json().catch(() => ({}));
    await requireMember(req);
    const admin = adminClient();
    const target = await resolveSource(admin, body);

    const postLimit = Math.min(Math.max(Number(body.post_limit || 10), 1), 50);
    const postMetricsLimit = Math.min(Math.max(Number(body.post_metrics_limit || 5), 0), 20);

    const read = await readMetricsSdk({
      apiKey: target.apiKey,
      businessId: target.businessId,
      platform: body.platform ? String(body.platform) : undefined,
      accountId: body.account_id ? String(body.account_id) : undefined,
      postLimit,
      postMetricsLimit
    });

    return json({
      ok: read.errors.length === 0,
      source: {
        id: target.source.id,
        label: target.source.label || null,
        business_id: target.businessId
      },
      reader: "social-sdk@0.6.0",
      read_at: new Date().toISOString(),
      accounts: read.accounts,
      posts: read.posts,
      errors: read.errors
    });
  } catch (error: any) {
    return json({
      ok: false,
      error: error?.message || "Error de lectura",
      detail: error?.detail || null
    }, Number(error?.status) || 500);
  }
});
