# Pending Work Register — JARVIS — Cross-device Personal AI Assistant

**Review date:** 2026-12-14  
**Reporting window:** 2026-12-13 Asia/Kolkata  
**Evidence head:** new / ad9756cb2729258c40f89c2da4ade939da48da88

**Rows updated 2026-12-29:** JARVIS-PW-03, JARVIS-PW-06, JARVIS-PW-08, JARVIS-PW-09. Other rows keep their 2026-12-14 to 2026-12-20 evidence.

| ID | Priority | Area | Pending work | State | Evidence / acceptance required |
|---|---|---|---|---|---|
| JARVIS-PW-01 | Critical | Browser validation | Verify Playwright Chromium provisioning and retain browser-smoke evidence for Chromium and Edge fallback. | PARTIALLY COMPLETE | CI #1516 / run 50281791382 passed `test/browser-smoke.mjs` with Edge 159 fallback; Playwright Chromium headless-shell was missing. |
| JARVIS-PW-02 | High | Device enrollment | Complete QR enrollment and signed LAN request tests on both physical Android phones. | PARTIALLY COMPLETE | PR #145 HTTPS listener and PR #147 LAN QR enrollment merged. Physical device acceptance NOT TESTED. |
| JARVIS-PW-03 | High | Extension | Run VS Code extension-host integration tests. | IMPLEMENTED BUT NOT VERIFIED | 8 of 8 host tests passed locally in an isolated VS Code on 2026-12-29. The `vscode-extension-host` job is no longer manual-only; close this row after it passes on `new`. |
| JARVIS-PW-04 | High | Voice / AI | Verify wake phrase, push-to-talk, interruption, local Ollama offline behavior and categorized memory privacy. | PARTIALLY COMPLETE | Current CI does not prove physical voice or offline runtime acceptance. |
| JARVIS-PW-05 | High | Safety | Verify approval/denial, exact email approval word, audit trail and social account actions using test accounts. | PARTIALLY COMPLETE | PR #144 merged; manual end-to-end acceptance not evidenced. |
| JARVIS-PW-06 | Medium | Security | Retain current new-head dependency audit evidence and separately verify GitHub alert dashboard. | PARTIALLY COMPLETE | Every code-scanning alert was reviewed on 2026-12-29 and none is open. Dependabot alerts are off; the owner must enable them. |
| JARVIS-PW-07 | Medium | DevOps | Verify Jenkins build/credential and release pipeline execution. | NOT VERIFIED | No connected Jenkins execution evidence available. |
| JARVIS-PW-08 | High | Release | Complete exact-candidate regression, extension-host, physical device acceptance and owner release approval. | PARTIALLY COMPLETE | Server release `b2094f12` is live on the Oracle server with owner approval, and rollback images are kept. Extension-host tests run and pass in CI (52580088254). Physical-device acceptance remains open. |
| JARVIS-PW-09 | High | Vercel access intent | Confirm companion production access is intended to be public and app-level controls are sufficient. | NOT VERIFIED | The Vercel copy has no server behind it and shows "Laptop unreachable". The owner must decide whether to retire or connect it. |

## Approval and dependency history

JARVIS PR #143 policy run 49105347647 failed because telegram 2.26.22 was not yet approved. Configuration PR #58 merged the owner-delegated approval at 2026-12-13 17:26:27 IST; Configuration policy run 49106525839 then passed. Do not re-open this as an unresolved dependency unless a later inventory shows a new delta.

Owner-controlled branch promotion remains outside this monitor. Paid Nexus remains paused and is not a blocker.


## Monitoring addendum — 2026-12-15

- **Critical — browser validation:** PR #147 run 49326952272 failed at `test/browser-smoke.mjs:206` (`page.waitForFunction` timeout). Playwright Chromium was not installed; Edge fallback did not complete the smoke. Resolve browser provisioning/timeout and rerun the full suite. Current-day head `b9dfa1492c3b80a8cd348e14df91d3e21e0ac8f4` also has failing CI run 49383823249.
- **High — release coverage:** 1,096 automated tests, Android build and extension unit tests passed on the in-window PR candidate; extension-host and downstream provenance/release steps were SKIPPED. Run extension-host tests.
- **High — device acceptance:** Test QR/LAN enrollment, TOTP approval, key rotation and HUD microphone behavior on both physical Android phones; NOT TESTED.
- PR #148 companion Vercel configuration passed CI 49339145377 and Organization gates 49339146887; current-day follow-up head `710ce35ed65ad1e03ddb4a574662826cdf9ef10b` also passed CI 49384021657. Production hosting/runtime remains NOT VERIFIED.

## Monitoring addendum — 2026-12-16

- **Critical — PR #147 browser validation:** commit `b9dfa1492c3b80a8cd348e14df91d3e21e0ac8f4`; run 49383823249 failed browser smoke after Playwright Chromium was missing and the Edge fallback timed out at `test/browser-smoke.mjs:206`. The 1,096 automated tests, Android build and extension unit tests passed; extension-host and downstream provenance/release steps were skipped. Resolve browser provisioning/timeout and rerun.
- **High — Android build repeatability:** documentation-head run 49450052772 failed because Maven Central returned HTTP 429 while Gradle resolved Android dependencies. Retry after rate limiting clears; do not treat this transient external response as a dependency vulnerability or source-code defect.
- **High — PR #148 hosting config:** commit `710ce35ed65ad1e03ddb4a574662826cdf9ef10b`; CI 49384021657 and gates 49384022522 passed. Production Vercel hosting/runtime remains NOT VERIFIED.
- Physical QR/LAN enrollment, TOTP approval, key rotation, microphone/wake behavior on both phones, extension-host tests, safe-action approval and exact-candidate release approval remain open.


## Monitoring addendum — 2026-12-19 (reporting window 2026-12-18)

- **JARVIS-PW-01 — Browser validation is PARTIALLY COMPLETE, not blocked:** run 50281791382 / CI #1516 passed `test/browser-smoke.mjs` using Microsoft Edge 159 fallback after Playwright Chromium headless-shell was missing. Provision/verify Playwright Chromium and retain both-browser evidence before closing the item.
- **JARVIS-PW-08 — Release remains NOT STARTED:** Vercel companion static deployment `dpl_GBJYE2ePEy3S9qPyLXawGKA7tVXE` is READY, but this does not establish Android/Desktop/iOS release, physical-device acceptance, GitHub release tagging or rollback.
- **JARVIS-PW-09 — Vercel access intent (High, NOT VERIFIED):** production protection is `all_except_custom_domains`; password protection and trusted-IP restrictions are disabled. Confirm the companion production domain is intended to be public and that app-level access control is sufficient; direct live HTTP/access verification was unavailable.


## Organization-wide documentation sync — 2027-01-02
**Repository:** `ASAA1229/JARVIS`  
**Default branch:** `main`  
**Latest observed main commit:** `35d65842` (latest commit date 2026-12-30).  
**Review basis:** GitHub default-branch commit history, open pull requests and open issues queried 2027-01-02.

- PR #205 — data safety, mirrored deletions, owner-token rotation and VM backup scripts; open against `new`.
- Issue #175 — laptop-core connectivity and secure device enrollment remain unverified. The 2026-12-27 read-only check found the UI available but the core disconnected/reconnecting and secure enrollment not configured. Do not bypass enrollment or enable privileged actions before authenticated enrollment is verified.

**Status interpretation:** Open pull requests are proposed work, not merged implementation. No epic state, completion score or release state is upgraded by this sync alone. Preserve existing feature and test evidence; re-evaluate each epic only when its acceptance criteria have new merged and verified evidence.

## Organization-wide epic and pending-work sync — 2027-01-02

**Latest observed main commit:** recorded in the repository project-status document.  
**Review basis:** GitHub default-branch commit history, open pull requests and open issues queried 2027-01-02.

Keep secure laptop-core connectivity/device enrollment, physical device acceptance, live account workflows and production verification open. PR #205 is not merged implementation.

**Evidence rule:** No epic score or state is changed by an open PR, a planned task or a code-only merge. Retain each acceptance item until the required tests, runtime/business validation and owner approval are evidenced.