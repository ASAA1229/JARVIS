# Capability Register — JARVIS parity assessment

**Assessed:** 2026-12-20 against `new` @ `d2579f2` (Merge PR #160).
**Benchmarks:** the publicly documented capabilities of OpenAI ChatGPT and its developer platform (Responses/Agents, Realtime voice, vision, image generation, file search, web search and deep research, memory, code interpreter, structured outputs, MCP and connectors, scheduled tasks, evals, tracing and guardrails), and Skydive-style real-time computer interaction (screen annotation, user redirection, manual takeover, task interruption, cross-app workflows).

JARVIS is local-first by design: Ollama is the default model provider, cloud providers are opt-in, and every action passes the policy gateway and its approval rules. Parity here means an equivalent capability inside that design. It does not mean calling the benchmark product.

## Evidence rules

- **Implemented**: the code is on `new` (or in the open PR named in the row) and has passing automated tests, or a documented live verification.
- **Partial**: some of the capability exists. The gap column says exactly what is missing.
- **Missing**: no code.
- **Broken**: code exists and its tests or CI fail.
- **Needs Verification**: code and unit tests exist, but the acceptance that matters (physical device, real desktop, live service) has not been evidenced.
- **Planned**: agreed backlog item with no code yet. (No row uses this status today; unbuilt items are listed as Missing.)

Baseline evidence for this assessment (2026-12-20, local Windows 11, Node 26):

| Check | Result |
|---|---|
| `npm run lint` (`tsc --noEmit`) on `d2579f2` | pass |
| `npm test` on `d2579f2` | 1,138 core tests: 1,137 pass, 0 fail, 1 skipped; 3 script tests pass; data guard unchanged |
| GitHub Actions, `JARVIS CI` on `new` @ `d2579f2` (run 50503719459) | success: validate, android-build, vscode-extension; vscode-extension-host **skipped** |
| `JARVIS Android APK` on `new` @ `d2579f2` (run 50503719567) | success |
| `Organization gates` on `new` @ `768ab11` (run 50471617917) | failure by design: promotion PR #158 (new→dev) lacks the owner-only `owner-authorized-promotion` label |

Rows marked "PR #N" came from pull requests that were open at the time of the assessment. PR #161 and PR #162 were merged into `new` on 2026-12-20, so every row counted as Implemented is now on `new` and `main`.

## Register

| ID | Benchmark capability | JARVIS evidence (code / tests) | Status | Exact gap | Priority | Depends on |
|---|---|---|---|---|---|---|
| JAR-LLM-01 | Chat with a model | `src/ai/ollamaProvider.ts`, `src/ai/llmBackends.ts`; `test/ollama_provider.test.ts`, `test/llm_backends.test.ts` | Implemented | Live Ollama run not part of CI (`npm run test:ollama` is manual) | P1 | — |
| JAR-LLM-02 | Model routing, local-first with opt-in cloud | `src/ai/providerRouter.ts`, `circuitBreaker.ts`, `llmPricing.ts`; `test/provider_router.test.ts`, `llm_routing`, `local_cloud_separation`, `llm_catalog_cost` | Implemented | — | P1 | — |
| JAR-LLM-03 | Streaming responses | Ollama streaming in `llmBackends.ts`; SSE in `src/server/ideRoutes.ts` and Studio | Partial | Cloud providers have no streaming adapter (`src/ai/aiProvider.ts` yields the whole reply as one chunk); HUD replies are not streamed | P2 | — |
| JAR-LLM-04 | Native function/tool calling (Responses tools) | Planner emits a JSON plan checked against `src/policy/toolRegistry.ts`; `test/policy_permission_matrix.test.ts`, `pipeline.test.ts` | Partial | No model-native tool-call loop (no `tool_calls`); tool results are not fed back to the model for a follow-up turn | P2 | JAR-LLM-06 |
| JAR-LLM-05 | Agents with handoffs between specialised agents | `src/conversation/agentOrchestrator.ts` routes advisory work to prompt profiles; `test/agent_contracts.test.ts` | Partial | Advisory only (it never invokes tools); no agent-to-agent handoff with shared state | P3 | JAR-LLM-04 |
| JAR-LLM-06 | Structured outputs (JSON schema) | Ollama `format: <schema>` in `ollamaProvider.ts`; local validation in `agentResponseContracts.ts` | Partial | Cloud formats use `json_object` only, not strict schemas | P3 | — |
| JAR-LLM-07 | Conversation state | `src/conversation/conversationSessionStore.ts`; `test/conversation_session_store.test.ts`, `conversation_session_persistence` | Implemented | — | P1 | — |
| JAR-VOI-01 | Speech-to-text | whisper.cpp provider in `src/voice/providers.ts`; `test/voice_providers.test.ts` | Needs Verification | Needs a local whisper.cpp install; physical voice acceptance open (PENDING_WORK JARVIS-PW-04) | P1 | — |
| JAR-VOI-02 | Text-to-speech | `src/voice/piperTts.ts`, browser speech in HUD; `test/piper_tts.test.ts` | Needs Verification | Same as JAR-VOI-01 | P1 | — |
| JAR-VOI-03 | Wake phrase and push-to-talk | `src/voice/wakeSession.ts`, `src/companion/hud.js`; `test/voice_hud.test.ts`, `wake_acknowledgement_and_tts_isolation` | Needs Verification | Physical microphone acceptance open (JARVIS-PW-04) | P1 | — |
| JAR-VOI-04 | Barge-in (interrupt the assistant by speaking) | `hud.js` cancels speech output when the owner starts a capture | Partial | Only an explicit capture (button or wake) interrupts; speech heard while JARVIS talks is ignored, so there is no voice-activity barge-in | P1 | JAR-VOI-05 |
| JAR-VOI-05 | Realtime speech-to-speech (streaming partial transcripts, incremental speech) | — | Missing | whisper.cpp runs on a whole utterance and Piper on the whole reply; no streaming audio path | P1 | JAR-LLM-03 |
| JAR-VIS-01 | Image input to the model | `images` on messages in `src/ai/llmBackends.ts` (Ollama and OpenAI formats); `test/llm_backends.test.ts` | Partial | No HUD or API path to attach an image to a request | P2 | — |
| JAR-VIS-02 | Screen understanding | `screen:observe`, `screen:read_text` (UI Automation + local OCR) in `src/computerUse/`; `test/computer_use.test.ts` | Implemented | — | P0 | — |
| JAR-IMG-01 | Image generation and editing | — | Missing | No local image model integration; adding one must stay local and free | P3 | — |
| JAR-RAG-01 | File search / RAG | `src/rag/` (BM25 + embeddings, SQLite/PostgreSQL/MongoDB stores, folder, HTTP and SQL connectors); `test/rag_core.test.ts`, `rag_stores`, `document_rag`, `document_rag_adversarial` | Implemented | — | P1 | — |
| JAR-RAG-02 | File upload and parsing | `src/memory/documentParser.ts`; `test/document_parser.test.ts`, `document_hostile_input` | Implemented | — | P2 | — |
| JAR-WEB-01 | Web search | `src/research/providers.ts`; `test/research_sources.test.ts` | Implemented | External providers are opt-in per request | P1 | — |
| JAR-WEB-02 | Deep research | `src/research/engine.ts` (plan, gather, claims, conflicts, cited answer); `test/research_engine.test.ts` | Partial | One gather pass; no iterative multi-hop browsing and no long-running background report | P2 | JAR-SCH-02 |
| JAR-WEB-03 | Browser context | `browser-extension/`, `src/browser/`; `test/browser_extension.test.ts`, `browser_traces`, `browser_api` | Implemented | Browser smoke uses the Edge fallback (Playwright Chromium missing, JARVIS-PW-01) | P2 | — |
| JAR-MEM-01 | Memory | `src/memory/personalMemoryStore.ts`, `memoryManager.ts`, `layers/`; `test/memory_layers.test.ts`, `memory_gateway`, `memory_companion` | Implemented | — | P1 | — |
| JAR-MEM-02 | Memory controls (view, export, delete) | `test/memory_export.test.ts`, `memory_deletion_scrub.test.ts` | Implemented | — | P1 | — |
| JAR-MEM-03 | Memory across devices | `src/sync/`; `test/device_sync.test.ts`, `sync_durability` | Needs Verification | Two physical devices not tested | P2 | JAR-DEV-01 |
| JAR-CODE-01 | Code interpreter (sandboxed execution with files and charts) | `terminal:run` exists but is approval-gated host execution, not a sandbox | Missing | No isolated runtime, no file/chart round trip | P2 | — |
| JAR-CODE-02 | Coding assistant | `src/developer/`, `src/ide/`, VS Code adapter; `test/developer_assistant.test.ts`, `ide`, `vscode_adapter` | Implemented | — | P1 | — |
| JAR-CODE-03 | VS Code extension in its host | `vscode-extension/` unit tests pass in CI | Needs Verification | `vscode-extension-host` CI job is skipped (JARVIS-PW-03) | P1 | — |
| JAR-CODE-04 | JARVIS → VS Code extension bridge (push actions into the editor) | — | Missing | JARVIS can open files through the adapter but cannot drive the extension | P2 | JAR-CODE-03 |
| JAR-MCP-01 | MCP client | `src/integrations/mcp/stdioClient.ts`; `test/integrations.test.ts` with `test/helpers/fakeMcpServer.mjs` | Implemented | — | P1 | — |
| JAR-MCP-02 | Owner-added MCP servers as tools | Integrations catalog (`src/integrations/catalog.ts`) | Partial | Only built-in integrations (WhatsApp, Telegram) use MCP; there is no way to register an arbitrary MCP server and expose its tools through the policy gateway | P2 | JAR-MCP-01 |
| JAR-MCP-03 | Expose JARVIS as an MCP server | — | Missing | — | P3 | JAR-MCP-02 |
| JAR-CON-01 | Connectors (messaging, social) | WhatsApp bridge, Telegram, social OAuth in `src/integrations/`; `test/integrations.test.ts`, `telegram_user_login`, `social_connect`, `social_operations` | Implemented | WhatsApp bridge was live-verified by the owner on 2026-12-12; social account actions with test accounts are open (JARVIS-PW-05) | P1 | — |
| JAR-SCH-01 | Scheduled tasks | `src/scheduler/scheduler.ts`; `test/schedule_planner.test.ts`, `scheduler_concurrency`, `scheduler_persistence_security` | Implemented | — | P1 | — |
| JAR-SCH-02 | Background tasks with recovery | `src/core/taskCoordinator.ts`, `taskJournal.ts`; `test/task_coordinator.test.ts`, `task_journal`, `task_state_restart`, `e2e_recovery` | Implemented | — | P0 | — |
| JAR-OBS-01 | Evals: retrieval and voice | `src/evaluation/offlineEval.ts`, `npm run eval`; `test/offline_evaluation.test.ts` | Implemented | Fixtures are synthetic | P2 | — |
| JAR-OBS-02 | Evals: planner tool routing and safety | `src/evaluation/plannerEval.ts`, `test/fixtures/eval/planner.synthetic.json`; `test/planner_eval.test.ts` (PR #162) | Implemented | Fixture is synthetic, 31 cases | P1 | — |
| JAR-OBS-03 | Tracing | Per-task step timeline, hash-chained audit (`src/audit/audit.ts`), request correlation, LLM metrics; `test/audit.test.ts`, `request_correlation`, `runtime_metrics` | Partial | No span-level timings per stage (plan, policy, approval, execute, verify) and no trace export or viewer | P2 | — |
| JAR-OBS-04 | Guardrails on actions | Policy gateway, tool registry, risk tiers, approvals, exact approval word for email (`src/policy/`, `src/core/service.ts`); `test/policy_permission_matrix.test.ts`, `approval_lifecycle`, `rejection_permissions` | Implemented | Manual end-to-end approval acceptance open (JARVIS-PW-05) | P0 | — |
| JAR-OBS-05 | Prompt-injection defence for untrusted content | Untrusted-content handling in research, RAG and browser prompts; `test/document_rag_adversarial.test.ts`, `document_hostile_input` | Partial | No injection cases in the planner eval; no output-side check that a plan was not steered by retrieved text | P2 | JAR-OBS-02 |
| JAR-OBS-06 | Model-graded evals and eval dashboards | — | Missing | — | P3 | JAR-OBS-02 |
| JAR-CU-01 | Computer use: observe → act → verify | `src/computerUse/engine.ts`; `test/computer_use.test.ts` | Implemented | — | P0 | — |
| JAR-CU-02 | Multi-monitor awareness | `screen:list_monitors`; `test/computer_use.test.ts` | Implemented | — | P1 | — |
| JAR-CU-03 | Screen annotation and teaching mode | `src/overlay/`, `overlay:show_guide`, `overlay:annotate`; `test/overlay.test.ts` | Implemented | — | P1 | — |
| JAR-CU-04 | Takeover detection inside an action | Engine stops when the mouse moves or the foreground window changes between attempts; `test/computer_use.test.ts` | Implemented | — | P0 | — |
| JAR-CU-05 | Task interruption | `cancelTask`, `stopAll`, `/api/task/cancel`, `/api/stop`; `test/revoke_all_and_reliability.test.ts`, `e2e_recovery` | Implemented | — | P0 | — |
| JAR-CU-06 | Manual takeover and handback for a running task | `pauseTask`/`resumeTask`, `TaskState.PAUSED`, `/api/task/pause`, `/api/task/resume`, HUD TAKE OVER / HAND BACK; `test/task_takeover.test.ts` (PR #161) | Implemented | A restart while paused moves the task to owner recovery (conservative); real-desktop run not done | P0 | JAR-CU-05 |
| JAR-CU-07 | User redirection mid-task | `resumeTask` with replacement steps or a new instruction; `test/task_takeover.test.ts` (PR #161) | Implemented | Redirect only at a pause point, not while a step is running | P1 | JAR-CU-06 |
| JAR-CU-08 | Natural-language access to computer use | Planner routes for overlay, UI Automation controls, and (PR #162) screen observe, read text, list monitors, scroll | Partial | `desktop:click_element` and `desktop:mouse_click` are reachable only through explicit operations or a model planner | P1 | JAR-OBS-02 |
| JAR-CU-09 | Cross-app workflows | Multi-step plans (for example copy in Chrome, paste in Notepad), workflow DAG engine with per-step approval; `test/workflow_execution.test.ts`, `workflow_live_dag`, `workflow_dag_service_recovery` | Implemented | No record-by-demonstration | P1 | — |
| JAR-CU-10 | Application adapters | VS Code adapter (`src/integrations/vscode`); `test/vscode_adapter.test.ts`, `app_adapter_contracts` | Partial | Only VS Code has an adapter; Office and browser adapters are open | P2 | — |
| JAR-CU-11 | Desktop agent on the persistent PowerShell host | `src/adapters/powershellHost.ts` serves computer use and VS Code; `test/powershell_host.test.ts` | Partial | `src/adapters/windowsDesktopAgent.ts` and `windowsWindows.ts` still start a PowerShell process per call (`execFile`) | P2 | — |
| JAR-CU-12 | Computer use on a real desktop | `npm run test:desktop` runner exists | Needs Verification | No retained real-desktop acceptance run | P1 | — |
| JAR-DEV-01 | Phone companion enrollment and signed requests | `android-app/`, `src/server/lanListener.ts`; `test/lan_listener.test.ts`, `android_protocol` | Needs Verification | Physical QR/LAN enrollment on both phones open (JARVIS-PW-02) | P1 | — |
| JAR-DEV-02 | Cross-device handoff (continue a task or conversation on another device) | Sync hub queues phone commands for the owner (`command.queue` in `src/sync/syncTypes.ts`) | Partial | No live hand-off of an active conversation or task between devices | P2 | JAR-DEV-01 |

## Counts and verified completion

| Status | Rows |
|---|---|
| Implemented | 26 |
| Partial | 14 |
| Missing | 6 |
| Broken | 0 |
| Needs Verification | 7 |
| Planned | 0 |
| **Total** | **53** |

**Verified completion: 26 / 53 = 49.1 %** (Implemented rows only; Partial and Needs Verification count as zero).
Both pull requests that were open during the assessment (#161 and #162) are merged, so this figure applies to `new` and `main`.

This percentage is a count of register rows, not a weighted product score, and it is separate from the progress score in [PROJECT_STATUS.md](PROJECT_STATUS.md).

## Top gaps (by priority and dependency)

1. JAR-VOI-05 / JAR-VOI-04: streaming speech and voice-activity barge-in (P1).
2. JAR-CU-08: natural-language routing to pointer actions (P1).
3. JAR-CU-12, JAR-VOI-01..03, JAR-DEV-01: physical and real-desktop acceptance (P1, owner hardware).
4. JAR-CODE-03: closed. The VS Code extension-host tests run on every push since 2026-12-29 (JARVIS CI 52580088254). The row and the counts above were not reassessed.
5. JAR-LLM-04: model-native tool calling with tool results fed back (P2).
6. JAR-CODE-01: sandboxed code execution (P2).
7. JAR-MCP-02: owner-added MCP servers behind the policy gateway (P2).
8. JAR-OBS-03: span-level tracing (P2).
9. JAR-DEV-02: cross-device handoff of an active task or conversation (P2).
10. JAR-CU-11 / JAR-CU-10: desktop agent on the PowerShell host, more app adapters (P2).


## Evidence synchronization note — 2027-01-02

2027-01-02 documentation sync: latest main commit 35d65842. Capability counts are retained; PR #205 is open and issue #175 shows secure device enrollment/laptop-core connectivity is not verified. Do not mark device-bound features verified until authenticated physical-device acceptance succeeds.
