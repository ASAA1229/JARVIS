#!/usr/bin/env bash
# Smoke test for the JARVIS server image with compose, without a model (JARVIS_AI_PROVIDER=none).
# For CI and build machines only: it creates its own asaa-edge network and a throwaway "caddy"
# container, so it refuses to run where asaa-edge already exists (such as the live VM).
#   deploy/oracle/smoke-test.sh [image]        default image: jarvis-core:local (build it first)
set -euo pipefail
cd "$(dirname "$0")"
IMAGE="${1:-jarvis-core:local}"
PROJECT="jarvis-smoke"
SMOKE_TAG="smoke-$$"
PUBLIC_HOST="jarvis.127-0-0-1.sslip.io"
CURL_IMAGE="curlimages/curl:8.24.0"

if docker network inspect asaa-edge >/dev/null 2>&1; then
  echo "asaa-edge already exists: not running the smoke test next to a real deployment." >&2
  exit 2
fi
WORK="$(mktemp -d)"
export JARVIS_ENV_FILE="$WORK/.env"
compose() { docker compose -p "$PROJECT" --env-file "$JARVIS_ENV_FILE" -f compose.yaml "$@"; }
cleanup() {
  docker rm -f caddy jarvis-smoke-stranger >/dev/null 2>&1 || true
  docker image rm "jarvis-core:$SMOKE_TAG" >/dev/null 2>&1 || true
  compose down -v >/dev/null 2>&1 || true
  docker network rm asaa-edge >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
docker network create asaa-edge >/dev/null
# compose.yaml runs jarvis-core:${JARVIS_IMAGE_TAG}: give the image under test a throwaway tag.
docker tag "$IMAGE" "jarvis-core:$SMOKE_TAG"

# Throwaway settings: a random owner token that never leaves this run.
{
  echo "JARVIS_PUBLIC_URL=https://$PUBLIC_HOST"
  echo "JARVIS_TRUSTED_PROXIES=caddy"
  echo "JARVIS_OWNER_CONTROL_TOKEN=$(head -c 48 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
  echo "JARVIS_AI_PROVIDER=none"
  echo "JARVIS_IMAGE_TAG=$SMOKE_TAG"
} > "$JARVIS_ENV_FILE"

compose up -d --no-build jarvis
cid="$(compose ps -q jarvis)"
echo "Waiting for the container healthcheck..."
state=starting
for _ in $(seq 1 60); do
  state="$(docker inspect -f '{{.State.Health.Status}}' "$cid")"
  [ "$state" = healthy ] || [ "$state" = unhealthy ] && break
  sleep 3
done
echo "health: $state"
if [ "$state" != healthy ]; then docker logs "$cid" 2>&1 | grep -v '^{' | tail -40; exit 1; fi

# The stand-in proxy is a long-running "caddy" container, as on the VM. It starts after JARVIS is healthy, so the
# first proxied request also checks that JARVIS re-resolves a proxy that (re)started after it.
docker run -d --name caddy --network asaa-edge --entrypoint sleep "$CURL_IMAGE" 600 >/dev/null

# probe <description> <expected HTTP status> <caddy | stranger container name> <curl args...>
probe() {
  local what="$1" expected="$2" name="$3"; shift 3
  local status
  if [ "$name" = caddy ]; then
    status="$(docker exec caddy curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" || true)"
  else
    status="$(docker run --rm --network asaa-edge --name "$name" "$CURL_IMAGE" -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" || true)"
  fi
  status="${status: -3}"
  if [ "$status" = "$expected" ]; then echo "ok   $what ($status)"; else echo "FAIL $what: got $status, expected $expected"; exit 1; fi
}
via_proxy=(-H "Host: $PUBLIC_HOST" -H 'X-Forwarded-Proto: https' -H 'X-Forwarded-For: 198.51.100.7')
probe "status through the proxy" 200 caddy "${via_proxy[@]}" http://jarvis:3000/api/status
probe "HUD page through the proxy" 200 caddy "${via_proxy[@]}" http://jarvis:3000/
probe "device API without a session is refused" 401 caddy "${via_proxy[@]}" http://jarvis:3000/api/tasks
probe "health without a session is refused" 401 caddy "${via_proxy[@]}" http://jarvis:3000/api/health
probe "owner login stays host-only" 404 caddy "${via_proxy[@]}" -X POST http://jarvis:3000/api/owner/login
probe "proxy without X-Forwarded-Proto" 403 caddy -H "Host: $PUBLIC_HOST" http://jarvis:3000/api/status
probe "direct connection from another container" 403 jarvis-smoke-stranger "${via_proxy[@]}" http://jarvis:3000/api/status
probe "loopback listener is not reachable" 000 jarvis-smoke-stranger http://jarvis:3001/api/status
if [ -n "${EXPECT_REVISION:-}" ]; then
  revision="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE")"
  if [ "$revision" = "$EXPECT_REVISION" ]; then echo "ok   image revision label ($revision)"; else echo "FAIL image revision label: got $revision, expected $EXPECT_REVISION"; exit 1; fi
fi
docker logs "$cid" 2>&1 | grep -E '^- (Host|Public URL|Model)|Public edge listener|listening on' || true
echo "SMOKE PASS"
