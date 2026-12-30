#!/usr/bin/env bash
# CI and build machines only: backup, restore drill, rollback drill and container token rotation against a throwaway
# deployment. Refuses to run next to a real one.
#   deploy/oracle/backup/test.sh [image]       default image: jarvis-core:local (build it first)
set -euo pipefail
cd "$(dirname "$0")"
IMAGE="${1:-jarvis-core:local}"
export JARVIS_PROJECT="jarvis-backup-test"
if docker network inspect asaa-edge >/dev/null 2>&1; then echo "asaa-edge already exists: not running next to a real deployment." >&2; exit 2; fi
run="$$"
WORK="/tmp/jarvis-backup-test-$run"
mkdir -m 700 "$WORK"
export JARVIS_ENV_FILE="$WORK/.env" JARVIS_BACKUP_DIR="$WORK/backups" JARVIS_BACKUP_KEEP=2
TAG="backup-test-$run"
compose() { docker compose -p "$JARVIS_PROJECT" --env-file "$JARVIS_ENV_FILE" -f ../compose.yaml "$@"; }
cleanup() {
  compose down -v >/dev/null 2>&1 || true
  docker image rm "jarvis-core:$TAG" "jarvis-core:$TAG-prev" >/dev/null 2>&1 || true
  docker network rm asaa-edge >/dev/null 2>&1 || true
  rm -rf "/tmp/jarvis-backup-test-$run"
}
trap cleanup EXIT
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1" >&2; exit 1; }
must_fail() { local what="$1"; shift; if "$@" >"$WORK/out" 2>&1; then cat "$WORK/out"; fail "$what: it should have been refused"; fi; pass "refused: $what ($(tail -1 "$WORK/out"))"; }
token() { head -c 48 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'; }

must_fail "backup without a deployment" ./backup.sh
docker network create asaa-edge >/dev/null
docker tag "$IMAGE" "jarvis-core:$TAG"
docker tag "$IMAGE" "jarvis-core:$TAG-prev"
OLD_TOKEN="$(token)"
printf 'JARVIS_PUBLIC_URL=https://jarvis.127-0-0-1.sslip.io\nJARVIS_TRUSTED_PROXIES=caddy\nJARVIS_OWNER_CONTROL_TOKEN=%s\nJARVIS_AI_PROVIDER=none\nJARVIS_IMAGE_TAG=%s\n' "$OLD_TOKEN" "$TAG" > "$JARVIS_ENV_FILE"
compose up -d --no-build --wait jarvis
container="$(compose ps -q jarvis)"
docker exec "$container" node -e "require('fs').writeFileSync('/app/data/probe.txt','before')"

./backup.sh
[ "$(docker inspect -f '{{.State.Health.Status}}' "$container")" = healthy ] || fail "JARVIS is back after the backup"
pass "JARVIS is running and healthy after the backup"
archive="$JARVIS_BACKUP_DIR/$(cut -d' ' -f3 "$JARVIS_BACKUP_DIR/latest.sha256")"
[ "$(stat -c %a "$archive")" = 600 ] || fail "archive permissions"
members="$(tar -tzf "$archive")"
grep -q '^state/devices.json' <<<"$members" || fail "the archive holds the state volume"
grep -q '^data/probe.txt$' <<<"$members" || fail "the archive holds the data volume"
pass "one private archive with both volumes"

docker exec "$container" node -e "require('fs').writeFileSync('/app/data/probe.txt','after')"
./restore-drill.sh "$archive" "jarvis-core:$TAG" "jarvis-core:$TAG-prev"
grep -q '"result":"pass".*"unreadable":\[\].*-prev"' "$JARVIS_BACKUP_DIR"/drills/drill-*.json || fail "drill record"
[ "$(docker exec "$container" cat /app/data/probe.txt)" = after ] || fail "the drill changed the live data"
[ -z "$(docker volume ls -q --filter name=jarvis-drill-)$(docker ps -aq --filter name=jarvis-drill-)" ] || fail "scratch objects were left behind"
pass "restore and rollback drill recorded; live data untouched; scratch removed"

must_fail "drill with another owner token" env JARVIS_OWNER_CONTROL_TOKEN="$(token)" ./restore-drill.sh "$archive" "jarvis-core:$TAG"
cp "$archive" "$WORK/damaged.tgz"; printf x >> "$WORK/damaged.tgz"; sed 's/  .*/  damaged.tgz/' "$archive.sha256" > "$WORK/damaged.tgz.sha256"
must_fail "drill with a changed archive" ./restore-drill.sh "$WORK/damaged.tgz" "jarvis-core:$TAG"
[ -z "$(docker volume ls -q --filter name=jarvis-drill-)" ] || fail "a failed drill left scratch volumes"

sleep 1; ./backup.sh; sleep 1; ./backup.sh
[ "$(find "$JARVIS_BACKUP_DIR" -name 'jarvis-vm-*.tgz' | wc -l)" = 2 ] && [ ! -e "$archive" ] || fail "retention"
pass "only the newest 2 archives are kept"

# Token rotation as documented for the VM: both tokens in .env, JARVIS stopped, then the setting is switched.
NEW_TOKEN="$(token)"
echo "JARVIS_OWNER_CONTROL_TOKEN_NEXT=$NEW_TOKEN" >> "$JARVIS_ENV_FILE"
compose stop jarvis >/dev/null
compose run --rm --no-deps jarvis node dist/ops/rotateOwnerTokenCli.js --apply --tokens-from-env | tee "$WORK/rotate"
if grep -qF -e "$OLD_TOKEN" -e "$NEW_TOKEN" "$WORK/rotate"; then fail "a token was printed"; fi
must_fail "start with the old token after a rotation" compose run --rm --no-deps jarvis
sed -i -e '/^JARVIS_OWNER_CONTROL_TOKEN=/d' -e 's/^JARVIS_OWNER_CONTROL_TOKEN_NEXT=/JARVIS_OWNER_CONTROL_TOKEN=/' "$JARVIS_ENV_FILE"
compose up -d --no-build --wait jarvis
compose exec -T jarvis node dist/ops/checkStateCli.js
must_fail "opening the state with the old token" compose exec -T -e "JARVIS_OWNER_CONTROL_TOKEN=$OLD_TOKEN" jarvis node dist/ops/checkStateCli.js
pass "rotated in the container; JARVIS is healthy with the new token"
echo "BACKUP TEST PASS"
