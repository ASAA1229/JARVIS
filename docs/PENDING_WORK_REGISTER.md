# JARVIS Pending Work Register

**Assessment:** 2026-12-12 08:36 IST · **Branch:** `new` · **Head:** `a9f42f1494b83d652a38c65ce586dc026fe74a90`

| Priority | Work item | Status | Completion evidence |
|---|---|---|---|
| P0 | MongoDB critical dependency remediation | BLOCKED | Review the two advisories and compatible supported driver versions; preserve API/ODM compatibility; approve dependency change through policy; rerun audit, typecheck, build and regression. Do not force the breaking 7.10.0 update. |
| P0 | Restore full validation pipeline | NOT TESTED | After approved security remediation, run TypeScript check/build, full automated tests, browser security smoke, Python release tooling, SHA-256 manifest and provenance on the exact candidate SHA. |
| P0 | Human approval and trust regression | NOT TESTED | Rerun default-deny, approval expiry/scope/replay/race, revoked approver, restart recovery, privacy-log exclusion and device-bound authorization tests. |
| P0 | Windows voice/desktop acceptance | BLOCKED BY DEVICE ACCEPTANCE | Test the physical Windows laptop: microphone, local wake, STT, interruption, app control, Notepad/desktop automation, consent, failure handling and false-accept/false-reject metrics. |
| P1 | Two Android devices | BLOCKED BY DEVICE ACCEPTANCE | Enroll two independent phones; test key custody, pairing, offline/reconnect, approvals, revocation, recovery and session isolation. |
| P1 | VS Code extension host | NOT TESTED | Run extension-host integration tests; current run only passed extension unit tests. |
| P1 | DAG and multi-step recovery | IMPLEMENTED BUT NOT VERIFIED | Rerun live DAG, partial failure, lock release, cancellation, uncertain-work reconciliation and owner-resume scenarios on the current candidate. |
| P1 | Local AI/provider integration | IMPLEMENTED BUT NOT VERIFIED | Verify Ollama availability, local-only default, no private-memory cloud fallback and bounded failure behavior on target hardware. |
| P1 | Release artifact and provenance | NOT TESTED | Re-run Python release tests, SHA-256 manifest, signature verification, SBOM/lockfile consistency and clean-room artifact verification. |
| P2 | Performance, backup and disaster recovery | PARTIALLY COMPLETE | Approve budgets, run longer soak and timed restore, verify backup retention/key custody and operational recovery ownership. |

Jenkins remains in use. Paid Nexus integration is intentionally paused and is not a blocker. No source or dependency change is made by this register.
