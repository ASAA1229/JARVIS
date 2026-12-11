# JARVIS Epic Register — 2026-11-14

| ID | Epic | Development | Testing | Integration | Acceptance/release |
|---|---|---|---|---|---|
| JAR-E01 | Core runtime and agent architecture | PARTIALLY COMPLETE (local; per-criterion classification) | test/agent_contracts.test.ts; test/conversation.test.ts; full suite 547 tests | Tool integration partial | Ongoing |
| JAR-E02 | Workflow orchestration/DAG | COMPLETE AND VERIFIED (local; per-criterion classification) | test/workflow_execution.test.ts; test/workflow_live_dag.test.ts; test/workflow_dag_service_recovery.test.ts | PRs #61/#63/#64/#65 merged | Operational acceptance pending |
| JAR-E03 | Capability catalogue/safe tools | COMPLETE AND VERIFIED (local; per-criterion classification) | test/app_catalogue_contract.test.ts; test/app_adapter_contracts.test.ts; test/policy_permission_matrix.test.ts | Allowlist catalogue integrated | Device acceptance pending |
| JAR-E04 | Windows desktop/developer automation | PARTIALLY COMPLETE (local; per-criterion classification) | test/windows_desktop_agent.test.ts; test/native_platform_adapters.test.ts; test/plugin_isolation.test.ts; test/developer_ci_commit_binding.test.ts | Adapters behind fail-closed contract | Physical device pending |
| JAR-E05 | Android/per-device sessions | BLOCKED BY EXTERNAL DEPENDENCY (local; per-criterion classification) | test/device_session_extra.test.ts; test/android_protocol.test.ts | Not assessed | Not accepted |
| JAR-E06 | Voice/wake word/audio privacy | PARTIALLY COMPLETE (local; per-criterion classification) | test/voice_utterance_guard.test.ts; test/offline_evaluation.test.ts; test/local_cloud_separation.test.ts | Not verified end to end | Not accepted |
| JAR-E07 | Local/cloud AI/provider integration | COMPLETE AND VERIFIED (local; per-criterion classification) | test/local_cloud_separation.test.ts; test/provider_router.test.ts; test/ollama_provider.test.ts | E2E not verified | Cost/privacy pending |
| JAR-E08 | Security/trust/human approval | COMPLETE AND VERIFIED (local; per-criterion classification) | test/policy_permission_matrix.test.ts; test/device_session_extra.test.ts; test/privacy_log_exclusion.test.ts | Fail-closed; providers disabled | Sensitive action pending |
| JAR-E09 | CI/CD/Jenkins/Nexus | PARTIALLY COMPLETE (local; per-criterion classification) | test/release_bundle_signing.test.ts; test/jenkins_boundary.test.ts; test/sbom_verification.test.ts | Jenkins/Nexus disabled (GAP-023/024 BLOCKED) | External integration pending |
| JAR-E10 | Monitoring/audit/recovery/operations | PARTIALLY COMPLETE (local; per-criterion classification) | test/monitoring_endpoints.test.ts; test/state_backup_restore.test.ts; test/perf_trend.test.ts | Cross-module not verified | Operational acceptance pending |

Recent repo history shows ongoing engineering, not full device/voice/user acceptance or production readiness.

**Reconciled 2026-11-14 (documentation owner):** development, testing, integration and acceptance columns updated to the verified evidence in PROJECT_STATUS.md. Local evidence is not CI evidence (no GitHub Actions run observed; `gh` unauthenticated) and nothing here is CI VERIFIED.

**Reconciled 2026-11-15 (documentation owner):** development, testing, integration and acceptance columns updated to the verified evidence in PROJECT_STATUS.md. Local evidence is not CI evidence (no GitHub Actions run observed; `gh` unauthenticated) and nothing here is CI VERIFIED.

---

## Discovery expansion — Sets 7–12 (2026-11-19)

The questionnaire phase is closed at Set 12. The user selected “all of the above” for every question in Sets 1–12. These selections are **candidate requirements for reconciliation**, not evidence of implementation, a committed delivery promise, or a change to Master Requirements Baseline v1.0.

New cross-cutting candidate requirement domains to map into the existing epic hierarchy:
- Shared architecture, bounded project ownership, API/event contracts, service identities, common directory, configuration and secrets, notifications, documents, search, workflow, audit, observability, reporting and shared AI services.
- Data architecture, domain ownership, master/reference data, validation, synchronization, consistency, privacy, classification, retention/deletion, import/export, migration, lineage, analytics, offline handling and AI data governance.
- Security governance, identity/authentication/authorization, privileged access, application/API/network/device/repository security, secure SDLC, supply-chain controls, encryption, monitoring, vulnerability/incident response, third-party controls and AI/JARVIS safeguards.
- CI/CD, build/test automation, artifact provenance, environment promotion, IaC, deployment strategies, rollback, infrastructure/platform cost controls, multi-platform support and pipeline observability.
- Quality engineering across requirements, acceptance criteria, unit/integration/API/UI/E2E/regression/performance/security/accessibility/compatibility/mobile/desktop/data/AI testing, test data, defects, release gates and UAT.

Reconciliation rules:
1. Preserve all existing epic IDs, evidence, status distinctions and repository-specific architecture.
2. Map applicable candidate requirements to Project → Epic → Sub-epic → Feature → User Story → Tasks → Acceptance Criteria → Dependencies → Status → Evidence.
3. Do not mark a capability implemented, tested, integrated, accepted or released from questionnaire selections alone.
4. Keep PLANNED / NOT ASSESSED / IMPLEMENTED-NEEDS-TESTING / TESTED / INTEGRATED / ACCEPTED / RELEASED distinctions explicit.
5. The approved Master Requirements Baseline v1.0 remains unchanged; any new baseline requires separate approval.
6. Planning/documentation only. No code, tests, deployment, merge, paid service, production change or release is authorized by this update.

Project epic coverage: JAR-E01–E09 plus existing later epic/gap work. Apply the candidate domains as cross-cutting sub-epics/features where applicable; do not create duplicate epics or change existing development/testing/integration/acceptance values without new evidence.

## Owner decision alignment — 2026-11-27

Map the confirmed owner decisions into existing epics; do not create duplicates or reset epic progress:
- Device and platform support: MSI Windows 11 plus two Android phones; Android Studio/SDK and free command-line build tooling.
- Voice and interaction: “Hey Jarvis” wake phrase and “Hi sir, I am ready to work” ready response; no continuous cloud audio upload.
- Identity and session security: per-device sessions; QR plus authenticator preference; safeguards for high-impact actions.
- Automation safety: payment apps remain excluded; consequential actions require appropriate authorization.
- CI/tooling: Jenkins in use; Nexus integration paused because it is paid.

This is a requirements update only; existing development/test status requires current evidence before promotion.

Current monitoring reference — 2026-12-02: project progress estimate 65.0%; JARVIS CI passed on new, Organization gates failed on new and dev. Physical Windows voice and two Android-device acceptance remain open. Epic statuses are not owner acceptance. See [EPIC_STATUS](EPIC_STATUS.md), [PROJECT_STATUS](PROJECT_STATUS.md), and the [organization monitoring report](https://github.com/ASAA1229/organization/blob/new/reports/ORGANIZATION_MONITORING_2026-12-02.md).

## Monitoring reference — 2026-12-07

Weighted epic progress remains **65.0%** (four complete locally × 1.00, five partial × 0.50 and one externally blocked × 0.00, divided by ten). Final documentation-only `new` head before this register refresh: `e26c26aeea9bfe6cc6fe049df7c02c672e3b2c01`; JARVIS CI run [47742844290](https://github.com/ASAA1229/JARVIS/actions/runs/47742844290) passed validation, Android build and VS Code extension tests; extension-host was skipped. Physical-device and owner-acceptance classifications remain unchanged. Jenkins remains in use; paid Nexus is intentionally paused and is not a blocker. See [EPIC_STATUS](EPIC_STATUS.md), [PROJECT_STATUS](PROJECT_STATUS.md), [PENDING_WORK_REGISTER](PENDING_WORK_REGISTER.md) and [RELEASE_READINESS](RELEASE_READINESS.md). Release remains NO-GO.

## Exact-head monitoring evidence — 2026-12-08 08:40 IST

Current `new` head `581fafd95a2a434e06418215a48cfb7bda1a28a0` passed JARVIS CI run [47743346979](https://github.com/ASAA1229/JARVIS/actions/runs/47743346979) on 2026-12-07 03:34:49–03:38:20 UTC. Validation (146379431192), Android build (146379430891) and VS Code extension unit tests (146379431178) passed; extension-host (146379432424) was skipped. This does not change any epic's development/integration/acceptance classification. Weighted progress remains **65.0%** (4 complete, 5 partial, 1 externally blocked). Separate Organization Policy/Governance workflow on this SHA: **NOT TESTED**. Release remains **NO-GO** pending physical-device, real-platform, DAG recovery, extension-host, live Jenkins/artifact and owner-acceptance evidence.

## Final documentation-head CI poll — 2026-12-08 08:40 IST

JARVIS documentation-head CI run [47976894906](https://github.com/ASAA1229/JARVIS/actions/runs/47976894906) on exact new head 49e4cb8309f73a806b2eb92daf802468a229b5f4 completed **SUCCESS**. VS Code extension job 147176382417, validation job 147176382733 and Android build job 147176383094 passed; extension-host job 147176383744 was **SKIPPED**. This supersedes the preceding in-progress poll for this run. Validation included the current dependency/SBOM, type/build, test, browser-security, release-tooling and artifact-provenance checks. No development, integration, physical-device or owner-acceptance classification is promoted; weighted epic progress remains **65.0%** and release remains **NO-GO**. Separate Organization Policy/Governance evidence on this JARVIS SHA remains **NOT TESTED**.

## Monitoring evidence update — 2026-12-09 08:55 IST

JARVIS `new` head `b0fae9407a6795432ee6eaa90907a35b9a29c505` completed CI run [47977352189](https://github.com/ASAA1229/JARVIS/actions/runs/47977352189) on 2026-12-08 UTC with overall **SUCCESS**. Validation job 147177922334, VS Code extension job 147177922822 and Android build job 147177922833 passed; VS Code extension-host job 147177924591 was **SKIPPED**. This supersedes the previous queued/in-progress statement for this exact head. Separate Organization Policy/Governance CI on this exact JARVIS SHA remains **NOT TESTED**.

Epic implementation classifications remain unchanged. The extension-host skip and separate Organization Policy/Governance NOT TESTED state remain explicit acceptance gaps; aggregate CI success does not close them. Weighted epic progress remains **65.0%**.

## Monitoring security and CI update — 2026-12-09 08:55 IST

The final documentation-head workflow [48221046049](https://github.com/ASAA1229/JARVIS/actions/runs/48221046049) on exact `new` head `8ad5e3aac8959c98b4a0a9dcc54f0fd3345b0a63` started 2026-12-09 03:27:43 UTC and was **IN PROGRESS** at the last poll. Validation job 148021039592 **FAILED** at `npm audit --audit-level=moderate`; the audit reported one **CRITICAL** `mongodb` finding for versions `>=3.3.3 <7.8.0 || >=6.11.0 <6.22.0`, including GHSA-qmhq-mh7j-xr7c and GHSA-77w5-j825-v4qm. The suggested `npm audit fix --force` would install `mongodb@7.10.0` (breaking change); do not apply automatically. VS Code extension job 148021039615 passed; extension-host job 148021040829 was **SKIPPED**; Android build job 148021039242 was still **IN PROGRESS** at last poll. This supersedes the earlier successful exact-head run as the latest security-gate evidence; preserve run 47977352189 as historical success before the advisory state was refreshed. No dependency or implementation changes were made. Progress remains **65.0%**; release remains **NO-GO**.

Record the critical dependency audit as a security/release gate, not an implementation completion. Epic development classifications and **65.0%** weighted progress remain unchanged.

## Monitoring reconciliation — 2026-12-10 08:17 IST

The current `new` branch head is `a00112996a522751cffeba3e17ae8c92385d73ca` (2026-12-09 17:19:54 UTC; commit message: `docs: update OLLAMA_TIMEOUT to 180 seconds across configuration files and documentation`). Commit inspection shows nine changed paths: `.env.example`, `README.md`, `docs/ARCHITECTURE.md`, `docs/DEVELOPMENT.md`, `src/ai/providerRouter.ts`, `src/pipeline/pipeline.ts`, `src/pipeline/types.ts`, `src/server/ideRoutes.ts`, and `test/ide.test.ts`. This is pre-existing repository history observed by monitoring, not a change made by this monitoring update; no non-Markdown path was edited by this update.

Exact-head JARVIS CI run [48360300568](https://github.com/ASAA1229/JARVIS/actions/runs/48360300568) completed **FAILURE**. Validation job `148504724501` failed at `npm audit --audit-level=moderate`; the log reports one **CRITICAL** `mongodb` finding affecting versions `>=3.3.3 <7.8.0 || >=6.11.0 <6.22.0`, with advisories [GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c) and [GHSA-77w5-j825-v4qm](https://github.com/advisories/GHSA-77w5-j825-v4qm). The audit proposes `npm audit fix --force` to install `mongodb@7.10.0`, explicitly identified by npm as a breaking change; do not apply automatically. Android build job `148504724687` passed; VS Code extension job `148504724422` passed; extension-host job `148504727261` was **SKIPPED**. The exact-head security gate remains failed.

Weighted epic progress remains **65.0%**: four complete × 1.00, five partial × 0.50 and one externally blocked × 0.00, divided by ten epics. The dependency audit changes security/release evidence, not implementation progress. Release remains **NO-GO**.

Remaining work: review the MongoDB dependency ancestry and select a compatible, non-forced remediation with owner review; rerun dependency audit, tests, build, SBOM and provenance on the resulting exact candidate; execute extension-host coverage; complete physical Windows and both Android-device acceptance; validate real macOS/Linux adapters; complete DAG crash/restart/checkpoint/approval-resume and owner-reconciled recovery; obtain separate Organization Policy/Governance evidence; complete privacy/operations review and explicit owner acceptance. Jenkins remains in use. Paid Nexus is intentionally paused and is not a blocker. Branch promotion timing remains owner-controlled and is not a blocker.

This monitoring update changes Markdown documentation only; it does not modify source code, configuration code, scripts, workflows, tests, dependencies, secrets or repository settings.

## Monitoring reconciliation — 2026-12-11 08:16 IST

**Current branch:** `new`  
**Exact current head:** `012fe700605b0a3c2b0b7297364e6d3ae106281d` (2026-12-10 19:27:03 UTC; merge commit). The preceding implementation commit `fe06424fb50bb60ea5c00a6f13c258677666283c` (2026-12-10 19:27:01 UTC, `feat: enhance database persistence with PostgreSQL support`) adds optional PostgreSQL persistence, PostgreSQL/MySQL structured-record mirrors, persistent app-launch approval grants, and associated tests. It also changes the declared MongoDB dependency from 6.12.0 to 6.22.0. These are pre-existing branch changes observed by monitoring, not changes made by this documentation update.

**Exact-head CI:** [JARVIS CI run 48628263779](https://github.com/ASAA1229/JARVIS/actions/runs/48628263779) completed **FAILURE** on this exact SHA (created 2026-12-10 19:27:06 UTC; completed 19:28:57 UTC).
- Validation job 149444848844: **FAIL** at dependency security audit. SBOM generation and lockfile verification passed; TypeScript check/build, automated tests, browser security smoke, Python release-tooling tests, SHA-256 manifest and provenance upload were **SKIPPED** after the audit failure.
- Android build job 149444848766: **PASS**; debug APK artifact publication step passed.
- VS Code extension job 149444848341: **PASS**.
- VS Code extension-host job 149444852368: **SKIPPED**.

The current validation log reports one **CRITICAL** MongoDB Node.js driver SRV-validation finding, affected range `mongodb >=3.3.3 <7.8.0`, advisory [GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c). The installed/locked version remains within that affected range. `npm audit fix --force` proposes `mongodb@7.10.0` and is explicitly a breaking change; do not apply automatically. The earlier GHSA-77w5-j825-v4qm finding was present in a preceding run; it is not listed in the current run's log and is not asserted as a current-head finding.

The PostgreSQL persistence and persistent-approval tests are present in the new implementation commit but were not executed by the failed validation job. They remain **NOT TESTED** on this exact head. Do not promote the new persistence work to accepted or verified.

**Weighted epic progress remains 65.0%**: four complete × 1.00, five partial × 0.50, one externally blocked × 0.00, divided by ten. The new code changes development evidence but does not change an epic's verified/accepted classification. **Release remains NO-GO.**

Branch comparison `main` → `new`: `new` is 63 commits ahead and 12 behind; `main` head `681673dc3b1fadeb75b498e4969d9fb356680bee`; `new` head `012fe700605b0a3c2b0b7297364e6d3ae106281d`. No merge or promotion was performed.

Remaining work: owner-reviewed compatible MongoDB remediation without a forced breaking update; rerun audit, SBOM, TypeScript, build, automated tests, browser smoke, Python release tooling and provenance on one exact candidate; execute extension-host coverage; complete physical Windows and both Android-device acceptance; validate real macOS/Linux adapters; complete DAG crash/restart/checkpoint/approval-resume and owner-reconciled recovery; obtain separate Organization Policy/Governance evidence; complete privacy/operations review and explicit owner acceptance. Jenkins remains in use; paid Nexus is intentionally paused and is not a blocker; branch-promotion timing is owner-controlled and is not a blocker.

This monitoring reconciliation is documentation-only. No source, configuration, script, workflow, test, dependency, secret or other implementation file was modified by this update.

## Cross-repository policy and post-documentation CI update — 2026-12-11 08:16 IST

The JARVIS documentation-only head after this refresh is `aa7ea489dcc7d32ea25227a39ed4d715a19a2215`. Its push workflow [48701445320](https://github.com/ASAA1229/JARVIS/actions/runs/48701445320) was **PENDING** with no jobs returned at the last poll; final result is **NOT VERIFIED**. The latest completed application-evidence run remains [48628263779](https://github.com/ASAA1229/JARVIS/actions/runs/48628263779), which failed the critical MongoDB audit as recorded above.

A cross-repository policy check on Configuration documentation head `b40a48ea84f3049c18d739d14767f3a02e4ee0ce`, run [48701565291](https://github.com/ASAA1229/Configuration/actions/runs/48701565291), now also flags JARVIS dependency changes:
- `@types/pg ^8.23.1` is a new dependency awaiting approval.
- The `mongodb` dependency specification differs from the approved policy snapshot.
- The policy job failed; this is not owner approval. Existing Configuration approval conflicts/missing references and other pending dependency requests remain separately recorded.

The `mongodb@6.22.0` declared in the JARVIS implementation commit remains within the current audit's reported affected range `>=3.3.3 <7.8.0`. No automatic or forced update was applied. JARVIS remains **65.0%**; the new persistence work and tests are not credited as verified because validation failed before the test/build steps. Release remains **NO-GO**.

Remaining owner/governance work includes review of `@types/pg`, reconciliation of the changed MongoDB specification, compatible security remediation, and a passing exact-candidate CI/security/test/provenance matrix. The pending documentation-head run must reach a terminal result before it can be treated as evidence. No dependency, source, test or policy file was changed by this monitoring update.

## Latest documentation-head workflow poll — 2026-12-11 08:16 IST

The latest JARVIS documentation head is `1ffd4118fa0ad69d57e87e2594c3ec6731d1d2a7`. Push run [48701965960](https://github.com/ASAA1229/JARVIS/actions/runs/48701965960) was **IN PROGRESS** at the last poll. Validation job 149703925097 had already **FAILED** at `npm audit --audit-level=moderate`; the log reports one **CRITICAL** MongoDB vulnerability covering `>=3.3.3 <7.8.0 || >=6.7.0 <7.9.0`, with advisories [GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c) and [GHSA-c5cf-gf4q-92vj](https://github.com/advisories/GHSA-c5cf-gf4q-92vj). The second advisory concerns OIDC ENVIRONMENT confusion that can bypass ALLOWED_HOSTS and expose human-callback bearer tokens. `npm audit fix --force` proposes mongodb@7.10.0 and is a breaking change.

VS Code extension job 149703925329 and Android build job 149703925411 were still running; extension-host job 149703926742 was **SKIPPED**. TypeScript/build, automated tests, browser security, Python release tooling and manifest/provenance steps were skipped after the audit failure. The run-level result remains **IN PROGRESS / NOT FINAL** at this poll. The completed code-head run 48628263779 remains **FAILURE**.

Configuration run [48702006883](https://github.com/ASAA1229/Configuration/actions/runs/48702006883) on the Configuration documentation head independently flags JARVIS `@types/pg ^8.23.1` as a new dependency and the MongoDB dependency specification as changed from the approved policy. These require owner/governance decisions; no approval is implied.

JARVIS weighted epic progress remains **65.0%**; the new PostgreSQL persistence work and its tests remain NOT TESTED because the validation gate failed before the test suite. Release remains **NO-GO**. Do not apply the forced breaking update or bypass the Configuration approval gate.

## Latest post-update CI poll — 2026-12-11 08:16 IST

Exact documentation head `d741006608d8413cdb2fc3d0ea2da9d3cfb8f7dc` triggered [run 48702241366](https://github.com/ASAA1229/JARVIS/actions/runs/48702241366), which remained **IN PROGRESS** at the last poll. Validation job 149704492258 **FAILED** the critical MongoDB dependency audit with GHSA-qmhq-mh7j-xr7c and GHSA-c5cf-gf4q-92vj; TypeScript/build, automated tests, browser security, release tooling and provenance steps were skipped. VS Code extension job 149704492116 **PASSED**; Android build job 149704491895 remained **IN PROGRESS**; extension-host job 149704493354 was **SKIPPED**. The workflow's final conclusion is not yet verified. JARVIS remains 65.0% and NO-GO.

## Terminal documentation-head CI result — 2026-12-11 08:16 IST

JARVIS documentation head `e4507aa07cc34e6396395ed21e2b40694e7f3887` completed [run 48702446381](https://github.com/ASAA1229/JARVIS/actions/runs/48702446381) with **FAILURE** (2026-12-11 02:59:56–03:01:50 UTC). Validation job 149705220630 failed the critical MongoDB audit: affected range `>=3.3.3 <7.8.0 || >=6.7.0 <7.9.0`, advisories GHSA-qmhq-mh7j-xr7c and GHSA-c5cf-gf4q-92vj; forced update to mongodb@7.10.0 is breaking. Android build 149705220977 and VS Code extension 149705221029 passed; extension-host 149705222838 was skipped. TypeScript/build, automated tests, browser security, Python release tooling and provenance steps were skipped after audit failure. Configuration policy run 48702569041 also failed dependency approval for new `@types/pg` and changed MongoDB spec. JARVIS remains **65.0%**, release **NO-GO**.
