#!/usr/bin/env bash
# Restore drill: proves that a backup archive works, without touching the live deployment.
#
#   restore-drill.sh <archive.tgz> [image ...]      default image: jarvis-core:0.1.0
#
# It restores into new scratch volumes, checks that every encrypted file opens with the owner token, starts each image
# on the restored state with no network at all, waits for it to be healthy, writes a record, and removes the scratch
# volumes. Give the current image and then the previous one to rehearse a rollback: the older build then has to start
# on state the newer one has already used. That says something about an older build only when the second image really is
# one; CI gives the same build twice.
#
# The owner token is read from JARVIS_OWNER_CONTROL_TOKEN or from JARVIS_ENV_FILE (default ../.env) and never printed.
set -euo pipefail
umask 077
[ $# -ge 1 ] || { echo "Usage: restore-drill.sh <archive.tgz> [image ...]" >&2; exit 2; }
archive="$(realpath "$1")"; shift
images=("$@"); [ ${#images[@]} -gt 0 ] || images=("jarvis-core:0.1.0")
env_file="${JARVIS_ENV_FILE:-$(dirname "$0")/../.env}"
records="${JARVIS_DRILL_DIR:-$(dirname "$archive")/drills}"

if [ -z "${JARVIS_OWNER_CONTROL_TOKEN:-}" ]; then
  [ -r "$env_file" ] || { echo "No owner token: set JARVIS_OWNER_CONTROL_TOKEN or JARVIS_ENV_FILE." >&2; exit 2; }
  JARVIS_OWNER_CONTROL_TOKEN="$(sed -n 's/^JARVIS_OWNER_CONTROL_TOKEN=//p' "$env_file" | tail -1 | tr -d "\r\"'")"
fi
export JARVIS_OWNER_CONTROL_TOKEN

started=$(date +%s)
echo "Checking the archive..."
(cd "$(dirname "$archive")" && sha256sum --check --status "$(basename "$archive").sha256") || { echo "Checksum missing or wrong: $archive" >&2; exit 1; }
members="$(tar -tzf "$archive")"
if grep -vqE '^(state|data)(/|$)' <<<"$members" || grep -qE '(^|/)\.\.(/|$)' <<<"$members"; then
  echo "The archive holds paths outside state/ and data/." >&2; exit 1
fi

run="$(date +%s)-$$"
cleanup() {
  docker rm -f "jarvis-drill-core-$run" >/dev/null 2>&1 || true
  docker volume rm "jarvis-drill-state-$run" "jarvis-drill-data-$run" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM
docker volume create "jarvis-drill-state-$run" >/dev/null
docker volume create "jarvis-drill-data-$run" >/dev/null
docker run --rm -i --network none --read-only --user 0 --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --entrypoint tar \
  -v "jarvis-drill-state-$run:/v/state" -v "jarvis-drill-data-$run:/v/data" "${images[0]}" -xzpf - -C /v < "$archive"

# Only the token is passed in: no database, model or event settings, and no network to reach anything live.
core=(--network none --read-only --tmpfs /tmp:size=64m --cap-drop ALL --security-opt no-new-privileges:true
  -e JARVIS_OWNER_CONTROL_TOKEN -e JARVIS_AI_PROVIDER=none -v "jarvis-drill-state-$run:/app/state" -v "jarvis-drill-data-$run:/app/data")
echo "Opening every encrypted file with the owner token..."
state="$(docker run --rm "${core[@]}" "${images[0]}" node dist/ops/checkStateCli.js)" || { echo "The restored state cannot be opened: $state" >&2; exit 1; }
echo "$state"

tested=""
for image in "${images[@]}"; do
  docker run -d --name "jarvis-drill-core-$run" "${core[@]}" "$image" >/dev/null
  health=starting
  for _ in $(seq 1 60); do
    health="$(docker inspect -f '{{.State.Health.Status}}' "jarvis-drill-core-$run")"
    if [ "$health" = healthy ] || [ "$(docker inspect -f '{{.State.Running}}' "jarvis-drill-core-$run")" = false ]; then break; fi
    sleep 2
  done
  revision="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")"
  echo "$image ($revision): $health"
  if [ "$health" != healthy ]; then docker logs "jarvis-drill-core-$run" 2>&1 | grep -v '^{' | tail -20 >&2; exit 1; fi
  docker stop -t 30 "jarvis-drill-core-$run" >/dev/null
  docker rm "jarvis-drill-core-$run" >/dev/null
  tested="$tested${tested:+,}{\"image\":\"$image\",\"revision\":\"$revision\",\"healthy\":true}"
done

mkdir -p "$records"
record="$records/drill-$(date -u +%Y%m%dT%H%M%SZ).json"
printf '{"result":"pass","finishedAt":"%s","seconds":%d,"archive":"%s","sha256":"%s","state":%s,"images":[%s]}\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(($(date +%s) - started))" "$(basename "$archive")" "$(cut -d' ' -f1 "$archive.sha256")" "$state" "$tested" > "$record"
echo "DRILL PASS, recorded in $record"
