# JARVIS deployment architecture

JARVIS runs in two places. They are separate cores with separate state. Neither one exposes the other.

| | Laptop core (primary, local-first) | Hosted companion core |
| --- | --- | --- |
| Where | Owner's Windows laptop | Oracle Cloud Always Free VM (Micro, 1 GB RAM), `deploy/oracle/` |
| Address | `http://127.0.0.1:3000` (loopback only) | `https://jarvis.129-203-101-218.sslip.io` (Caddy, Let's Encrypt) |
| Started by | `npm start` or `deploy/local/` scripts | `docker compose up -d jarvis` in `deploy/oracle/` |
| Model | Local Ollama on loopback | None by default (`JARVIS_AI_PROVIDER=none`, degraded mode); the `ollama` sidecar needs a bigger VM |
| State | `data/` and `%LOCALAPPDATA%\JARVIS` on the laptop | Docker volumes `jarvis_jarvis-state` and `jarvis_jarvis-data` on the VM |
| Windows features | Yes (apps, desktop automation, WhatsApp bridge on loopback port 38080) | No |

There is no Render, Vercel or other hosted backend for the core, and none is planned. The hosted core costs
nothing (Oracle Always Free, sslip.io, Let's Encrypt). The paid cloud model providers stay optional and
unconfigured unless the owner adds a key. Even with a key, the router uses a cloud provider only for a task the
owner authorized, and never for requests that carry personal memory (`src/ai/providerRouter.ts`).

## Laptop core: loopback only, unchanged

- The main listener always binds `127.0.0.1` (`JarvisServer.start()` in `src/server/server.ts`). No setting
  changes that. Requests whose `Host` is not a loopback name get 403 (DNS-rebinding defence).
- Host-only routes (owner login, owner recovery, owner-token bootstrap enrollment) also check that the socket is
  loopback.
- The optional LAN listener (`JARVIS_LAN_HOST`) is HTTPS, accepts only private RFC 1918 clients and serves only
  the device API. It is off by default.
- The optional edge listener (`JARVIS_EDGE_PORT`) is off by default. If it is turned on outside a container,
  it binds `127.0.0.1`, and a non-loopback `JARVIS_EDGE_HOST` is refused at startup
  (`readEdgeListenerConfig` in `src/server/edgeListener.ts`). So the laptop never listens on `0.0.0.0` by
  accident. `deploy/Caddyfile.example` shows a same-host proxy over a private VPN.

## Hosted companion core

```text
phone app / browser ──HTTPS──▶ Caddy (asaa-edge-caddy-1, ports 80/443 only)
                                  │ docker network asaa-edge (172.18.0.0/16), plain HTTP
                                  ▼
                         jarvis:3000  edge listener  ── trusted-proxy gate, then device auth
                         127.0.0.1:3001 loopback listener (inside the container only: healthcheck, owner CLI)
```

### Network exposure

- On the VM, only Caddy publishes ports (80 and 443). Port 80 only redirects to HTTPS. The `jarvis` service
  publishes no port. `scripts/verify-deploy.mjs` checks from outside that 3000 and 3001 are closed.
- `JARVIS_EDGE_HOST=0.0.0.0` is set in `compose.yaml`. The server accepts a non-loopback bind only when it
  detects a container (`/.dockerenv` or `/run/.containerenv`). There, the bind is reachable only on the
  container's docker networks.
- The edge listener accepts a connection only from `JARVIS_TRUSTED_PROXIES`. On the VM that is the `asaa-edge`
  subnet, and ranges wider than /8 are refused. It then requires `X-Forwarded-Proto: https` and the public
  `Host`. Everyone else gets 403. `X-Forwarded-For` is believed only from a trusted proxy.
- The container runs as the non-root `node` user, with a read-only root filesystem, all capabilities dropped,
  `no-new-privileges` and a memory limit.

### Authentication on every route

The edge serves only:

1. Read-only status for the HUD and health checks (`GET /api/status`, `GET /api/voice/status`) and static HUD and
   companion assets. These carry no personal data.
2. Enrollment and SSO steps. Each one is gated by a single-use secret that the owner issued, or by the identity
   provider with MFA and the `jarvis-owner` role.
3. Device API routes. Each needs a live device session whose requests are signed with the device's enrolled
   Ed25519 key. Without one, the edge or the route answers 401 or 404. Enrollment approval and security settings
   also need a fresh authenticator (TOTP) code.

Owner-token routes (`/api/owner/*`, `/api/enrollment/challenge`) and the password Studio service are never
routable through the edge, even with a valid token. They exist only on the in-container loopback listener and are
used through `docker compose exec jarvis node scripts/owner-*.mjs`.

Tests that enforce this:

- `test/edge_listener.test.ts`:
  - the gate rules;
  - container-only wildcard binding;
  - a sweep that calls every edge-reachable API path with no session and with a forged session, and expects a
    refusal every time;
  - the full proxy flow: bootstrap, TOTP, phone enrollment with owner approval, and signed calls.
- `deploy/oracle/smoke-test.sh` (CI `server-image` job): the built image behind a stand-in Caddy. It checks the
  healthcheck, the status, 401 on `/api/tasks` and `/api/health` without a session, 404 on owner login, 403
  without `X-Forwarded-Proto` or from a non-proxy container, the loopback port unreachable, and the image revision
  label.
- `scripts/verify-deploy.mjs` (*Deployment verification* workflow): the same properties against the live address.

### Secrets and state

- Secrets live only in `deploy/oracle/.env` on the VM (mode 600, never committed): the owner control token, and
  the optional OIDC and cloud-model settings. The image never contains `.env`, because
  `Dockerfile.dockerignore` is an allow-list.
- Device keys, TOTP state, sessions and memory are in the `jarvis-state` volume, encrypted with the owner control
  token, except public keys. A redeploy rebuilds the image only. It keeps `.env` and both volumes, so enrolled
  devices (including the owner's phone) stay enrolled.
- Backup, restore and rollback steps are in `deploy/oracle/README.md`.

## Release flow and verification

1. Work on a `fix-*` branch cut from `new`, then open a PR into `new`. Promote `new` to `dev`, then `dev` to `main`,
   without skipping a stage.
2. CI (`.github/workflows/ci.yml`) runs on pushes to `main`, `dev`, `new` and `fix-*`, and on PRs into them:
   - dependency audit, SBOM check, typecheck, build, unit and integration tests, browser smoke test;
   - VS Code extension tests;
   - the server image (amd64 smoke test and arm64 build);
   - the Android build and unit tests.

   CodeQL (`codeql.yml`) scans the same branches.
3. Deploys are manual, from the latest `main`, using the steps in `deploy/oracle/README.md` "Upgrade". The build
   records the commit as the image label `org.opencontainers.image.revision`.
4. `node scripts/verify-deploy.mjs --expect-sha <main sha> --deployed-sha <label>` verifies the live address and
   the deployed commit. The workflow also runs on every push to `main`, daily, and on demand. Those runs check
   only the public behaviour, because the commit is read on the VM and is not served over HTTP.
