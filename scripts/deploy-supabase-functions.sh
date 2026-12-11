#!/usr/bin/env bash
# Despliegue reproducible de las edge functions de LINK RRSS.
#
# Por que existe: la funcion desplegada link-rrss-zernio no tenia codigo propio,
# era un import de 161 caracteres a raw.githubusercontent.com del commit
# 8e278630. Si el repo se hacia privado o GitHub fallaba, la funcion dejaba de
# arrancar. Desde esta rama el repo es la fuente de verdad y se despliega desde
# aqui.
#
# Uso:
#   export SUPABASE_ACCESS_TOKEN=...   # token personal de Supabase (no va al repo)
#   ./scripts/deploy-supabase-functions.sh            # despliega las dos funciones
#   ./scripts/deploy-supabase-functions.sh webhook    # solo la de entrada
#   ./scripts/deploy-supabase-functions.sh zernio     # solo la de salida
#
# Requiere Supabase CLI >= 1.200 (https://supabase.com/docs/guides/cli).
set -euo pipefail

PROJECT_REF="${PROJECT_REF:-zgbnjlrxzvzpigmwidsp}"
TARGET="${1:-all}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v supabase >/dev/null 2>&1; then
  echo "Falta Supabase CLI. Instalala y vuelve a intentar: https://supabase.com/docs/guides/cli" >&2
  exit 1
fi
if [ -z "${SUPABASE_ACCESS_TOKEN:-}" ]; then
  echo "Falta SUPABASE_ACCESS_TOKEN en el entorno. No se guarda en el repo." >&2
  exit 1
fi

# Guardia: ninguna funcion puede volver a importar codigo desde un commit publico.
if grep -rn "raw.githubusercontent.com" supabase/functions --include='*.ts'; then
  echo "Hay imports remotos en supabase/functions. El despliegue se detiene: el codigo tiene que vivir en el repo." >&2
  exit 1
fi

deploy_webhook() {
  echo "==> link-rrss-zernio-webhook (sin verify_jwt: firma HMAC de Zernio)"
  supabase functions deploy link-rrss-zernio-webhook \
    --project-ref "$PROJECT_REF" --no-verify-jwt
}

deploy_zernio() {
  echo "==> link-rrss-zernio (con verify_jwt: sesion LINK del usuario)"
  supabase functions deploy link-rrss-zernio \
    --project-ref "$PROJECT_REF"
}

case "$TARGET" in
  all)     deploy_webhook; deploy_zernio ;;
  webhook) deploy_webhook ;;
  zernio)  deploy_zernio ;;
  *) echo "Uso: $0 [all|webhook|zernio]" >&2; exit 2 ;;
esac

echo
echo "Comprobacion rapida de la entrada (debe responder 200 con JSON):"
curl -s -o /dev/null -w '  GET /functions/v1/link-rrss-zernio-webhook -> %{http_code}\n' \
  "https://${PROJECT_REF}.supabase.co/functions/v1/link-rrss-zernio-webhook" || true
echo "Comprobacion rapida de la salida (401 sin sesion es lo esperado):"
curl -s -o /dev/null -w '  POST /functions/v1/link-rrss-zernio -> %{http_code}\n' \
  -X POST "https://${PROJECT_REF}.supabase.co/functions/v1/link-rrss-zernio" || true
