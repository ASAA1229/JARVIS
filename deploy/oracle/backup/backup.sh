#!/usr/bin/env bash
# Backup of the JARVIS state on this VM: one archive with both volumes, a checksum, and a bounded history.
# Run by jarvis-backup.timer (see README.md). The archive stays on the VM; pull-vm-backup.ps1 copies it off.
#
# JARVIS is stopped while the files are copied (usually a few seconds), so the databases are consistent, and it is
# started again even if the copy fails. Only a power loss or a killed script leaves it stopped (see README.md).
#
# The copy that a token rotation makes first (before-token-rotation-*) is left out: it still opens with the old token.
#
#   JARVIS_BACKUP_DIR   default ~/jarvis-backups
#   JARVIS_BACKUP_KEEP  archives kept, default 14
#   JARVIS_PROJECT      compose project, default jarvis
set -euo pipefail
umask 077
PROJECT="${JARVIS_PROJECT:-jarvis}"
DIR="${JARVIS_BACKUP_DIR:-$HOME/jarvis-backups}"
KEEP="${JARVIS_BACKUP_KEEP:-14}"
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "JARVIS_BACKUP_KEEP must be a positive number." >&2; exit 2; }

mkdir -p "$DIR"
cd "$DIR" # every file below is named relative to this folder, with a fixed prefix
exec 9>./.lock
flock -n 9 || { echo "Another backup is running." >&2; exit 1; }

container="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=jarvis")"
[ "$(wc -w <<<"$container")" = 1 ] || { echo "Expected one jarvis container in compose project $PROJECT." >&2; exit 1; }
# docker run would silently create a missing volume and back up nothing.
for volume in jarvis-state jarvis-data; do docker volume inspect "${PROJECT}_$volume" >/dev/null; done
image="$(docker inspect -f '{{.Image}}' "$container")"
was_running="$(docker inspect -f '{{.State.Running}}' "$container")"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
stopped=0
finish() {
  if [ "$stopped" = 1 ]; then docker start "$container" >/dev/null && stopped=0; fi
  rm -f "./.partial-jarvis-vm-$stamp.tgz"
}
trap finish EXIT
trap 'exit 1' INT TERM

if [ "$was_running" = true ]; then
  stopped=1
  docker stop -t 30 "$container" >/dev/null
fi
# The JARVIS image itself provides tar, so nothing extra is downloaded. No network, volumes read-only.
docker run --rm --network none --read-only --user 0 --cap-drop ALL --cap-add DAC_READ_SEARCH --entrypoint tar \
  -v "${PROJECT}_jarvis-state:/v/state:ro" -v "${PROJECT}_jarvis-data:/v/data:ro" "$image" \
  -czf - --anchored --exclude='state/before-token-rotation-*' --exclude='data/before-token-rotation-*' -C /v state data > "./.partial-jarvis-vm-$stamp.tgz"
if [ "$stopped" = 1 ]; then docker start "$container" >/dev/null; stopped=0; fi

gzip -t "./.partial-jarvis-vm-$stamp.tgz"
mv "./.partial-jarvis-vm-$stamp.tgz" "./jarvis-vm-$stamp.tgz"
sha256sum "jarvis-vm-$stamp.tgz" > "./jarvis-vm-$stamp.tgz.sha256"
cp "./jarvis-vm-$stamp.tgz.sha256" ./.latest.new && mv ./.latest.new ./latest.sha256

# Retention: only names with the exact timestamp form count; they sort by time, oldest first.
mapfile -t stamps < <(find . -maxdepth 1 -type f -name 'jarvis-vm-*.tgz' -printf '%f\n' | sed -nE 's/^jarvis-vm-([0-9]{8}T[0-9]{6}Z)\.tgz$/\1/p' | sort)
for ((i = 0; i < ${#stamps[@]} - KEEP; i++)); do
  rm -f "./jarvis-vm-${stamps[i]}.tgz" "./jarvis-vm-${stamps[i]}.tgz.sha256"
done
echo "Backup jarvis-vm-$stamp.tgz ($(stat -c %s "./jarvis-vm-$stamp.tgz") bytes)."

if [ "$was_running" = true ]; then
  for _ in $(seq 1 40); do
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container")"
    [ "$health" = healthy ] && exit 0
    sleep 3
  done
  echo "The backup is complete, but JARVIS is not healthy after the restart ($health)." >&2
  exit 1
fi
