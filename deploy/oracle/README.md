# JARVIS core on a cloud VM (Oracle Cloud Always Free)

This folder runs the JARVIS core server in Docker, so the phone app and browsers can use JARVIS while the
laptop is off. It targets an Oracle Cloud Always Free VM (Ubuntu 24.04, Ampere arm64). The image is
multi-arch, so any Docker host works.

It does not create the VM, DNS or TLS. The shared edge (Caddy on the docker network `asaa-edge`, set up
from the cloud repo) serves `https://jarvis.<ip-with-dashes>.sslip.io` and proxies to the container
service `jarvis` on port 3000. Nothing in this compose file publishes a port on the VM.

| File | Purpose |
| --- | --- |
| `Dockerfile` | Core server image: compiled TypeScript on `node:24.24-bookworm-slim` (pinned by digest), runs as the non-root `node` user, with a healthcheck. |
| `Dockerfile.dockerignore` | Allow-list build context: `.env`, `data/` and the apps never enter the image. |
| `compose.yaml` | The `jarvis` service (joins the external `asaa-edge` network) plus the `ollama` model sidecar on a private network. |
| `.env.example` | Every setting the deployment reads, without values. |
| `backup/` | State backup with a systemd timer, off-VM copy, restore and rollback drill, and their CI test (`test.sh`). |
| `smoke-test.sh` | CI and build-machine smoke test. It refuses to run where `asaa-edge` already exists. |

## What runs where

- **Loopback listener `127.0.0.1:3001`** (inside the container only). This is where the host-only owner routes
  live: owner-token bootstrap, owner recovery and owner login. The healthcheck also uses it. Nothing outside
  the container can reach it.
- **Edge listener `0.0.0.0:3000`** (plain HTTP, reachable only on the docker networks; compose sets
  `JARVIS_EDGE_HOST=0.0.0.0`, which the server accepts only inside a container, and outside one the edge
  listener defaults to and requires loopback). It accepts a
  connection only from the proxies listed in `JARVIS_TRUSTED_PROXIES`, and everyone else gets 403. A request
  must also carry `X-Forwarded-Proto: https` and the public `Host`. Because the proxy is checked first,
  `X-Forwarded-For` and `X-Forwarded-Proto` are believed only when they come from the proxy itself.
- **What the edge serves:**
  - the phone device API;
  - the HUD and `/companion` pages;
  - the single-use enrollment steps (exchange/status/details, redeem) and SSO;
  - other `/api/` calls only with a live, signed device session. The route still checks the device's
    permission and, for enrollment approval and security settings, a fresh authenticator code.
- **What the edge never serves:** owner-token routes such as `/api/owner/*` and `/api/enrollment/challenge`,
  even when the token is sent.
- **Enrollment QR codes** carry `server=<JARVIS_PUBLIC_URL>`, so the phone app connects to the public HTTPS
  host and never to `127.0.0.1` or a LAN address.
- **Model:** the `ollama` sidecar (free, CPU) serves `llama3.2:3b` by default.
  - `JARVIS_AI_LOCAL_HOSTS=ollama` lets JARVIS treat that private container like loopback. Only
    single-label docker service names are accepted there.
  - With `JARVIS_AI_PROVIDER=none` there is no model (degraded mode). Device enrollment, approvals, memory,
    reminders and the phone API still work. Chat replies say that no model is configured, and the startup
    log says `Model: none configured (degraded mode ...)`.
- **What a cloud core cannot do:** Windows-only features (launching laptop apps, desktop automation, the
  WhatsApp bridge on the laptop) need the laptop. The cloud core does not reach the laptop.

## Volumes

| Volume | Mount | Contents | Back up? |
| --- | --- | --- | --- |
| `jarvis-state` | `/app/state` | Device identities and public keys, owner authenticator (TOTP) state, sessions, encrypted personal memory, conversations, schedules and integration secrets. | Yes. This is the important one. |
| `jarvis-data` | `/app/data` | Audit log, RAG index, model routing settings and other working data. | Yes. |
| `ollama-models` | `/root/.ollama` | Downloaded model weights. | No. Pull the model again instead. |

Memory and device keys share `jarvis-state` on purpose. Every encrypted state file is named after
`JARVIS_DEVICE_STATE_PATH`, and the optional database mirror (`JARVIS_POSTGRES_URL`) copies that one folder.
All of it is encrypted with `JARVIS_OWNER_CONTROL_TOKEN`, except public keys. **Without that token a backup
cannot be read**, so store the token separately from the backups (for example, in a password manager).

## First deploy

Do these steps on the VM, as a user in the `docker` group.

1. Get the code and create the settings file:
   ```sh
   git clone https://github.com/ASAA1229/JARVIS.git && cd JARVIS/deploy/oracle
   cp .env.example .env && chmod 600 .env
   ```
2. Fill in `.env`:
   - `JARVIS_PUBLIC_URL`: for example `https://jarvis.203-0-113-5.sslip.io`, using the VM's public IP with dashes.
   - `JARVIS_TRUSTED_PROXIES`: the Caddy service name on `asaa-edge` (for example `caddy`), its IP, or the
     subnet from `docker network inspect asaa-edge`.
   - `JARVIS_OWNER_CONTROL_TOKEN`: generate it with
     `openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`. Never paste it into chat or commit it.
   - Leave the model settings empty for the defaults, or set `JARVIS_AI_PROVIDER=none`.
3. Make sure the edge network exists. The cloud repo's Caddy stack creates it; for a first test,
   `docker network create asaa-edge` also works.
4. Build and start JARVIS. The first arm64 build takes a few minutes.
   ```sh
   docker compose up -d --build
   docker compose exec ollama ollama pull llama3.2:3b         # about 2 GB, once
   docker compose exec ollama ollama pull nomic-embed-text    # semantic memory search, once
   docker compose ps                                          # jarvis should become "healthy"
   ```
5. Check the public address from any machine:
   ```sh
   curl -s https://jarvis.203-0-113-5.sslip.io/api/status    # {"status":"ONLINE",...}
   ```
6. Create the first owner device. The VM has no browser, so the server prints a single-use link:
   ```sh
   docker compose exec jarvis node scripts/owner-bootstrap-link.mjs
   ```
   Scan the QR code, or open the link, on the device that should become the first owner device (for example,
   the phone's browser). Then choose **Enroll This Browser** within two minutes. The link works only while no
   device is enrolled, and only once.
7. On that owner device, open `/companion`, set up the authenticator (TOTP), and add other devices:
   - **Phone app:** use *Create enrollment* to get a QR code, scan it with the JARVIS companion app, then
     approve the request with a fresh authenticator code. The QR code already contains the public address.
   - **Other browsers:** do the same from the owner device. If OIDC is configured, a browser can also use
     *Sign in with SSO*. Register `<JARVIS_PUBLIC_URL>/auth/callback` at the identity provider; MFA and the
     `jarvis-owner` role are required.

## Upgrade

```sh
cd JARVIS && git fetch origin && git checkout --detach origin/main
cd deploy/oracle
docker tag jarvis-core:0.1.0 jarvis-core:prev 2>/dev/null || true     # rollback point
# The build can take longer than an SSH session survives on a small VM: run it detached and follow the log.
JARVIS_GIT_COMMIT=$(git rev-parse HEAD) nohup docker compose build jarvis > ~/jarvis-build.log 2>&1 &
tail -f ~/jarvis-build.log                                           # Ctrl+C once it has finished
docker compose up -d jarvis       # only jarvis on a 1 GB VM (JARVIS_AI_PROVIDER=none); add ollama on bigger VMs
docker compose ps
docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' jarvis-jarvis-1   # deployed commit
```

The state volumes and `.env` are kept. Take a backup first (next section) when the release notes mention state
changes. Then check the public address from any machine with Node.js 24:

```sh
node scripts/verify-deploy.mjs --url https://jarvis.203-0-113-5.sslip.io \
  --expect-sha "$(git rev-parse origin/main)" --deployed-sha <commit printed by docker inspect above>
```

It checks that `/api/status` is ONLINE over HTTPS with HSTS, that device routes answer 401 without a session (also
with a forged one), that owner routes are absent, that plain HTTP redirects to HTTPS and that ports 3000/3001 are
closed. The commit is deliberately not served over HTTP.

## Backup

`backup/backup.sh` stops JARVIS for a few seconds, archives both state volumes into one file, starts JARVIS again and
waits until it is healthy. It keeps the newest 14 archives in `~/jarvis-backups`, each with a SHA-256 checksum.

```sh
~/JARVIS/deploy/oracle/backup/backup.sh
```

To run it every day at 20:30 UTC, install the timer once (check `User` and the path in the service file first):

```sh
cd ~/JARVIS/deploy/oracle/backup
sudo cp jarvis-backup.service jarvis-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now jarvis-backup.timer
systemctl list-timers jarvis-backup.timer      # next run
journalctl -u jarvis-backup.service -n 20      # last result
```

If the VM loses power, or the script is killed, during those seconds, JARVIS stays **stopped**: Docker does not restart a
container that was stopped on purpose, and later backups leave a stopped JARVIS stopped. Check and start it with:

```sh
cd ~/JARVIS/deploy/oracle && docker compose ps -a jarvis     # "Exited" means stopped
docker compose start jarvis
rm -f ~/jarvis-backups/.partial-jarvis-vm-*.tgz              # the unfinished archive, if any
```

A backup on the same VM does not survive losing the VM. Copy it to another computer daily with
`backup/pull-vm-backup.ps1`. It verifies the checksum, keeps 14 copies and fails when the newest backup is older than
24 hours:

```powershell
.\pull-vm-backup.ps1 -SshHost ubuntu@<vm-address> -KeyFile <ssh key> -Destination D:\jarvis-vm-backups
```

Memory, chats and secrets in the archive are encrypted with the owner token. The audit log and the knowledge-base index
data (titles, sources, vectors) are not, so keep the copies private. The token is not in the archive: store it
separately. Deleted data stays in older archives until they rotate out (`docs/DATA-SAFETY.md`).

Optionally, `JARVIS_POSTGRES_URL` (for example a free Neon database) keeps a continuous encrypted mirror of the state
files. On start, JARVIS restores any file that is missing locally from it.

## Restore drill

`backup/restore-drill.sh` proves that an archive works without touching the live deployment. It restores into scratch
volumes, opens every encrypted file with the owner token, starts JARVIS on the copy with no network, writes a record to
`~/jarvis-backups/drills/` and removes the scratch volumes. Name the previous image as well to rehearse a rollback. That is a test of
the older build only if the second image really is one; CI runs the drill with the same build twice:

```sh
cd ~/JARVIS/deploy/oracle/backup
./restore-drill.sh ~/jarvis-backups/jarvis-vm-<time>.tgz jarvis-core:0.1.0 jarvis-core:prev
```

It starts a second JARVIS next to the live one for about a minute, so on a 1 GB VM prefer another Docker host with a
copy of the archive, its `.sha256` file and the token.

## Restore

This deletes the live state and puts the archive in its place. Check the archive with the drill first. If the current state
can still be read, back it up too, so the restore can be undone (the higher limit keeps this extra backup from removing the
oldest archive, which may be the one you are restoring):

```sh
JARVIS_BACKUP_KEEP=1000 ~/JARVIS/deploy/oracle/backup/backup.sh
```

Then restore. Each step runs only if the one before it worked:

```sh
cd ~/jarvis-backups && sha256sum --check jarvis-vm-<time>.tgz.sha256 &&
cd ~/JARVIS/deploy/oracle && docker compose stop jarvis &&
docker run --rm -i --user 0 --network none --entrypoint sh -v jarvis_jarvis-state:/v/state -v jarvis_jarvis-data:/v/data \
  jarvis-core:0.1.0 -c 'find /v/state /v/data -mindepth 1 -delete && printf "{\"at\":\"%s\",\"source\":\"backup\",\"files\":[]}" "$(date -u +%FT%TZ)" > /v/state/jarvis-restored.json && tar xzpf - -C /v' < ~/jarvis-backups/jarvis-vm-<time>.tgz &&
docker compose start jarvis
```

The `jarvis-restored.json` file marks the state as restored: the orphan purge of the database mirrors then refuses to run
until you have checked the result (`docs/DATA-SAFETY.md`).

Restore needs the same `JARVIS_OWNER_CONTROL_TOKEN` that encrypted the backup.

## Change the owner token

The token is in `.env` on the VM, outside the container, so the switch is done by hand after the conversion:

```sh
cd ~/JARVIS/deploy/oracle
echo "JARVIS_OWNER_CONTROL_TOKEN_NEXT=$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=')" >> .env
docker compose stop jarvis &&
docker compose run --rm --no-deps jarvis node dist/ops/rotateOwnerTokenCli.js --apply --tokens-from-env
```

The tool also asks the `jarvis` service itself and refuses while it answers, hangs, or cannot be proven stopped.

When it reports "State converted", edit `.env`: put the new value in `JARVIS_OWNER_CONTROL_TOKEN`, delete the `_NEXT`
line, then run `docker compose up -d --no-build jarvis`. If it is interrupted, run the last command again; JARVIS refuses to start on
half-converted state. **Do not roll back to an older build before the rotation is finished**: older builds do not know about
it and would open half-converted state. Earlier backups still open with the old token (`docs/DATA-SAFETY.md`).

## Rollback

Never roll back while an owner token rotation is unfinished (`state/owner-token-rotation.json` exists): finish it first. CI
does not test an older build on newer state; rehearse that with the restore drill and your real previous image.

Every deploy builds from the checked-out commit, so a rollback means checking out the previous commit and
building again:

```sh
cd JARVIS && git log --oneline -5             # find the last good commit
git checkout <good-commit>
cd deploy/oracle && docker compose up -d --build
```

If the bad release already changed the state files, restore the backup taken before the upgrade, then return
to `main` with `git checkout main` once the fix is released. To pin a tested image instead of building, set
`JARVIS_IMAGE_TAG` in `.env` to a tag you built earlier (for example
`docker tag jarvis-core:0.1.0 jarvis-core:good-YYYYMMDD` before upgrading, then `JARVIS_IMAGE_TAG=good-YYYYMMDD`), then run
`docker compose up -d --no-build`.

## Recovery and owner commands

These run inside the container against the loopback listener and use the owner token from the environment:

```sh
docker compose exec jarvis node scripts/owner-recovery.mjs reset-authenticator
docker compose exec jarvis node scripts/owner-recovery.mjs revoke-device <deviceId>
docker compose exec jarvis node scripts/owner-recovery.mjs revoke-all     # then bootstrap again (step 6)
```

## Smoke test (CI or a build machine, never the live VM)

```sh
docker build -f deploy/oracle/Dockerfile -t jarvis-core:local .
bash deploy/oracle/smoke-test.sh jarvis-core:local
```

The script starts the `jarvis` service without a model and waits for `healthy`. It then checks, from a
stand-in `caddy` container started after JARVIS (so a proxy that restarts later is covered), that the status and HUD pages work through the proxy headers. It also checks
that the following are refused: owner login, requests without `X-Forwarded-Proto`, direct connections from
other containers, and the loopback port. CI runs it in the `server-image` job, which also builds the
`linux/arm64` image.
