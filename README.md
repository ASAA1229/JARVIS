# JARVIS

JARVIS is a local-first personal AI assistant. A Node.js 24 / TypeScript core runs on the owner's Windows PC and serves a browser HUD. A native Android companion app, a VS Code extension and a browser extension connect to it as separately enrolled clients.

It is a development project and is **not released**. The current evidence-based status, open acceptance gates and the release decision are in [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) and [docs/RELEASE_READINESS.md](docs/RELEASE_READINESS.md). Code being present does not mean it has passed acceptance.

## Repository layout

| Path | What it is |
|---|---|
| `src/` | Core assistant: HTTP server and HUD (`server/`, `companion/`), AI provider routing (`ai/`), planner, workflows and scheduler, memory and RAG, policy and approvals, audit, identity, voice, desktop adapters, integrations (WhatsApp, Telegram, social accounts), Studio, site AI gateway |
| `test/` | Core tests (`node --test`), plus `browser-smoke.mjs` |
| `vscode-extension/` | `jarvis-learn` VS Code extension (unit and extension-host tests) |
| `browser-extension/` | Browser extension source; `npm run build:browser-extension` emits Chromium and Firefox builds into `browser-extension/dist/` |
| `android-app/` | Native Kotlin companion app (`com.jarvis.companion`, minSdk 28, targetSdk 35) |
| `docs/DATA-SAFETY.md` | How deletion, owner token rotation, backup and restore work, with the owner's steps |
| `scripts/` | Release, provenance, backup, owner-token, database and test-runner scripts; `scripts/integrations/whatsapp/` sets up the WhatsApp bridge |
| `tests/` | Python tests for the release tooling |
| `contracts/`, `schemas/` | ASAA ecosystem registry contract and release/provenance JSON schemas |
| `ci/jenkins/`, `Jenkinsfile` | Jenkins pipeline and agent scripts |
| `deploy/` | Example Caddy reverse-proxy config; `deploy/local/` has PowerShell scripts to install, start, stop, check, roll back and uninstall a local bundle |
| `docs/` | Status and evidence registers (see below) |

## Run it locally (Windows)

Prerequisites: Node.js 24, npm, Git and Windows 11 (the desktop adapter is Windows-focused). Ollama is the default local model provider.

```powershell
ollama pull llama3.2:latest
npm install
# Create .env in the repo root (it is gitignored), then generate the owner token:
node scripts/configure-owner-token.mjs
npm start            # tsx src/index.ts
```

Open http://127.0.0.1:3000/ for the HUD. The main server binds to loopback only. Keep `.env`, keys, tokens and `data/` out of Git.

### Supervised start (used by the desktop Companion)

`scripts/core-supervisor.mjs` starts the core the way the Windows desktop Companion (`JARVIS.exe`) does, and the Companion imports it from this folder:

- It probes `GET /api/status` on `http://127.0.0.1:<PORT>/` (`PORT` from `.env`, default 3000). A JARVIS that already answers is reused, and a second copy is never started.
- If another program holds the port, it reports that program's name and PID and does not start.
- Otherwise it runs `node --import tsx src/index.ts` directly (no npm/cmd wrapper, so the PID it holds is the server) and waits up to 90 s for `/api/status`.
- A failed start is retried up to 3 times. A core that crashes after it was ready is restarted up to 2 times. After that, Retry starts a fresh budget.
- On stop it sends the core a graceful `jarvis:shutdown` IPC message, then ends the process tree after 12 s (the core itself gives its database mirror up to 10 s to flush). It only ever stops a core it started. The core also shuts down when its parent's IPC channel closes, so a crashed Companion does not leave it running.
- The core's console output goes to the log file, with codes, tokens and credentials masked.

```powershell
npm run start:supervised   # start (or reuse) JARVIS; Ctrl+C stops what it started. Log: data/logs/core-supervisor.log
npm run status             # does JARVIS answer, and who owns the port? (exit code 0 = up)
```

Other entry points:

- `npm run studio`: standalone JARVIS Studio (defaults: UI port 54403, API port 54404, core port 3000).
- `npm run site-key`, `ingest-key`, `ide-key`, `browser-key`: issue client keys for the site AI gateway, ingestion, the VS Code extension and the browser extension.
- `npm run owner-recovery`: owner recovery helper.
- `npm run db:check`: database health check, reading `.env` if present.

## Checks

| Command | What it runs |
|---|---|
| `npm run lint` | `tsc --noEmit` |
| `npm run build` | `tsc` |
| `npm test` | Core `node --test` suite plus the on-site change detection test, with a check that tests do not change the `data/` directory |
| `npm run test:browser` | Browser security smoke (Playwright Chromium, falling back to an installed Edge) |
| `npm run test:extension` / `test:extension:host` | VS Code extension unit / extension-host tests |
| `npm run test:all` | All suites via `scripts/run-all-tests.mjs` |
| `npm run test:desktop` | Desktop acceptance runner (real Windows host) |
| `npm run test:ollama` | Checks a local Ollama install |
| `npm run perf`, `npm run eval` | Performance soak and offline evaluation |

Python release-tooling tests: `python -m unittest discover -s tests -t . -v`.

## Configuration

Settings come from environment variables (usually `.env`). The most common ones:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Main server port (loopback) |
| `JARVIS_OWNER_CONTROL_TOKEN` | none | Owner token (32 to 256 URL-safe characters); owner enrollment is disabled without it |
| `OLLAMA_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT` | `http://localhost:11434` | Local model provider |
| `JARVIS_EMBED_MODEL` | `nomic-embed-text` | Embedding model for retrieval |
| `JARVIS_CLOUD_OPENAI_*`, `JARVIS_CLOUD_ANTHROPIC_*`, `JARVIS_CLOUD_GEMINI_*`, `JARVIS_CLOUD_AZURE_OPENAI_*` | unset | Optional cloud providers; used only when configured |
| `JARVIS_LAN_HOST`, `JARVIS_LAN_PORT`, `JARVIS_LAN_TLS_CERT`, `JARVIS_LAN_TLS_KEY` | port `3443` | Optional HTTPS LAN listener for the phone app (device API and HUD files only, private-network clients only; requires a certificate and key) |
| `JARVIS_EDGE_PORT`, `JARVIS_EDGE_HOST`, `JARVIS_PUBLIC_URL`, `JARVIS_TRUSTED_PROXIES` | unset, `127.0.0.1` | Optional plain-HTTP listener behind a TLS-terminating proxy (cloud VM). A non-loopback `JARVIS_EDGE_HOST` (such as `0.0.0.0`) is accepted only inside a container. It accepts only the listed proxies, `X-Forwarded-Proto: https` and the public host, and serves the phone/companion surface only. See `deploy/oracle/README.md` |
| `JARVIS_AI_PROVIDER`, `JARVIS_AI_LOCAL_HOSTS` | `ollama`, unset | `none` runs without a model (degraded mode). Single-label docker service names (for example `ollama`) are treated as local model hosts |
| `JARVIS_STANDALONE_STUDIO` | on | `false` skips the separate loopback password Studio service (headless servers) |
| `JARVIS_SITE_GATEWAY_PORT`, `JARVIS_SITE_GATEWAY_HOST` | unset, `127.0.0.1` | Optional site AI gateway |
| `JARVIS_POSTGRES_URL`, `JARVIS_MONGODB_DB`, `JARVIS_MYSQL_URL` | unset | Optional database persistence |
| `JARVIS_RAG_STORE` and `JARVIS_RAG_*` | `local` (SQLite) | Document RAG store and connectors |
| `JARVIS_WAKE_PHRASE`, `JARVIS_WHISPER_*`, `JARVIS_PIPER_*` | | Voice: wake phrase, local speech recognition and speech output |
| `JARVIS_OWNER_PHONE` | unset | Owner phone number for WhatsApp one-time-code sign-in |
| `JARVIS_TELEGRAM_*` | unset | Telegram bot and owner-account sign-in |

The code reads more variables than this (search `src/` for `JARVIS_`).

## Integrations

- **WhatsApp:** a local WhatsApp MCP bridge, set up with `node scripts/integrations/whatsapp/whatsapp-mcp.mjs setup` and started (and paired) with `... whatsapp-mcp.mjs bridge`. It listens on loopback port 38080, is protected by a token and logs only the message kind and length. It is used for messaging and for one-time-code owner sign-in.
- **Telegram:** bot linking and owner-account sign-in by phone number and login code.
- **Social accounts:** OAuth connections. Posting and other account operations wait for approval in the HUD.

## Phone companion

The Android app enrolls by scanning a QR code shown by the PC. The QR code carries the LAN listener address. The phone holds an Ed25519 key and signs its requests, and it can open the HUD and Studio. `src/companion` can also be deployed to Vercel as a static site (`vercel.json`); the phone app still talks to the PC's device API over the LAN. Physical-device acceptance is still open (see the status docs).

The first screen (companion 0.2.0) uses the HUD's dark theme. A status chip shows Not connected, Waiting for approval or Connected, plus the server host. A guided card walks through the five connection steps (server address, enrollment link, request, owner approval, check and connect), and the next step's button is highlighted. The server must be an HTTPS origin (`https://host` or `https://host:port`, no path). An enrollment QR may carry either the LAN listener address or a public HTTPS host name. To prefill the server field at build time, run `gradle -p android-app :app:assembleDebug -PjarvisDefaultServer=https://jarvis.example.com`. The default is empty, and an address saved on the phone takes precedence. `gradle -p android-app :app:testDebugUnitTest` runs the JVM unit tests for address validation and the guided flow.

## Cloud VM deployment

`deploy/oracle/` holds a multi-arch Docker image (non-root, with a healthcheck) and a compose file. Together they run the core behind the shared Caddy edge (`asaa-edge` network), with an optional Ollama sidecar and named volumes. The README there covers deploy, first owner device, upgrade, backup, restore and rollback. With the edge listener on, enrollment QR codes carry the public HTTPS URL instead of the LAN address. It runs as a separate companion core on an Oracle Cloud Always Free VM at https://jarvis.129-203-101-218.sslip.io; the laptop core is unchanged and stays loopback-only. [docs/DEPLOYMENT-ARCHITECTURE.md](docs/DEPLOYMENT-ARCHITECTURE.md) describes the trust boundaries, and `node scripts/verify-deploy.mjs` checks the public address from outside (the *Deployment verification* workflow runs it too).


## Computer use

Computer use (PR #153, merged) observes the foreground window through UI Automation and local OCR, acts with the pointer, and verifies the result. The click-through overlay (PR #156) highlights targets and shows teaching steps. If the owner moves the mouse or switches windows between attempts, the engine stops and hands control back.

Merged on 2026-12-20:

- Manual takeover and handback of a running multi-step task (`/api/task/pause`, `/api/task/resume`, HUD TAKE OVER / HAND BACK), with optional redirection of the remaining steps: PR #161.
- Planner routing eval (`npm run eval`) and plain-language routes for screen observe, read text, list monitors and scroll: PR #162.

## CI

- `.github/workflows/ci.yml` (JARVIS CI): runs on pushes to `new`, `test`, `fix` and `fix-*`, and on pull requests into `new`/`dev`. It runs SBOM and lockfile verification, a dependency audit, type check and build, the core tests, the browser smoke test, the Python release-tooling tests and SHA-256 provenance on Windows. Separate jobs run the VS Code extension unit tests, the Android build and the server image (`server-image`: amd64 build and compose smoke test, then an arm64 build). The extension-host job is currently skipped.
- `.github/workflows/android-apk.yml`: builds the debug APK when `android-app/**` changes on `new`.
- `.github/workflows/organization-gates.yml`: organization change-control and cross-repository policy checks on pull requests.

## Status documents

- [Project status](docs/PROJECT_STATUS.md): progress score, component states, CI evidence
- [Epic register](docs/EPIC_REGISTER.md) and [epic status](docs/EPIC_STATUS.md)
- [Pending work register](docs/PENDING_WORK_REGISTER.md)
- [Capability register](docs/CAPABILITY-REGISTER.md): parity assessment against ChatGPT / OpenAI platform and Skydive-style computer use, one row per capability with evidence and status
- [Release readiness](docs/RELEASE_READINESS.md)

Branches: work goes on `fix-<topic>` branches with pull requests into `new`. Promotion `new` → `dev` → `main` is controlled by the owner.
