# JARVIS for VS Code

ASAA's coding assistant, backed by **your own JARVIS on this computer**. The extension talks only to a loopback URL (`jarvis.url`, default `http://127.0.0.1:3000`). JARVIS uses its local provider by default; nothing goes to a cloud model unless the owner has allowed that in JARVIS itself.

It also keeps the earlier **JARVIS Learn** capture: redacted learning episodes that stay pending until the owner approves them in Studio.

## Setup

1. Start JARVIS (`npm start` in the JARVIS repository).
2. Create an **IDE key**: in JARVIS Studio go to Learning, then "JARVIS for VS Code (IDE keys)", or run `npm run ide-key -- create vscode` (also `list` and `revoke <name|id>`). Keys made in Studio are bound to your owner device, so chat can use approved memory and documents. Keys made from the CLI only reach approved episodes and standards unless you pass `--device <id>`.
3. In VS Code run **JARVIS: Set IDE key**. The key is kept in VS Code SecretStorage, not in settings.
4. Optional: **JARVIS: Set ingest key** turns on learning capture (a separate key with a separate scope).

## What an IDE key can do

Only three things: stream chat (`/api/ide/chat`), search approved knowledge (`/api/ide/search`), and read the allowlisted organization standards (`/api/ide/standards`). Every other JARVIS API returns 401 or 403 for it: devices, approvals, gateway keys, owner panels and Studio. Keys are stored hashed, rate limited per key, audited without request content, accepted from loopback only, and can be revoked at once.

## Chat

Open the JARVIS icon in the activity bar (or press `Ctrl+Alt+J`).

- **Streaming answers** with markdown and conversation history.
- **Context chips**: the current file and selection are added automatically. Click a chip to leave it out. Add `@file:path`, `@folder:path` or `@symbol:Name` in the message, or use the + buttons.
- **Code-block actions**: Copy, Insert at the cursor, Apply (opens a diff review and writes only when you accept), Run for shell blocks (you confirm the exact command first).
- **Chat / Agent** switch at the top.

## Slash commands

| Command | What it does |
| --- | --- |
| `/explain` `/fix` `/review` `/refactor` `/test` `/document` `/optimize` `/security-check` | Work on the selection or current file. |
| `/generate-tests` `/create-api` `/create-component` `/create-db` | Return multi-file changes that you review as diffs. |
| `/search-code` | Search the local workspace index (no model call). |
| `/run` | Proposes one command. It runs only when you click Run and confirm. |
| `/commit` | Drafts a message from the staged diff. It commits only after you confirm. |
| `/deploy` | Shows the deploy steps documented in the README, deploy docs or package.json scripts. It never deploys by itself, and each step needs its own confirmation. |
| `/org-standards` `/architecture` `/coding-guidelines` `/security-policy` `/project-context` | Answer only from the organization governance registry, the Configuration policies and approved JARVIS knowledge. If a source is missing, JARVIS says so and does not answer from memory. |
| `/rag-search` | Answers from workspace snippets plus approved JARVIS knowledge. |
| `/knowledge-search` | Lists approved episodes, memory and documents that match. |

### Your own commands

Add `.jarvis/commands/<id>.md` to the workspace, or run **JARVIS: New custom slash command...** to start from a bundled example. The file name is the command id. Built-in ids cannot be replaced.

```markdown
---
description: Explain the current file to a newcomer
requires: file            # any of: file, selection, workspace, staged-diff
edits: false              # true = the reply is a reviewed multi-file change
hint: what to focus on
---
Explain {{path}} ({{language}}) for someone new to the project.
{{args}}

{{code}}
```

Placeholders: `{{path}}`, `{{language}}`, `{{code}}`, `{{args}}`, `{{problems}}`, `{{diff}}`, `{{platform}}`. Values are substituted once and never expanded again.

## Agent mode

Describe a task. JARVIS returns a plan and structured file changes.

- JARVIS reads and proposes changes only inside folders in the current VS Code workspace. Use **JARVIS: Add project folders to workspace...** to choose additional projects; the local index updates for those folders.
- The default review opens one combined before/after diff for the whole task, then asks once before applying all changes. You can instead review each file separately. Changes use a WorkspaceEdit and can be undone.
- Each command the agent wants to run needs your approval and runs in a visible terminal.
- If a test or build command fails, the agent may try to fix it up to `jarvis.agent.maxFixIterations` times (at most 5). Commands and model calls per task are capped too.
- Secret files (`.env*`, keys, certificates, `Token.txt`, credentials) and excluded paths are never read, sent or changed.

Use `/git-diff` in chat to show the active workspace repository's current status and staged/unstaged tracked-file diff. Secret and excluded paths are filtered. Untracked file contents are not part of `git diff`.

## Workspace index

A local keyword (BM25) index in the extension's global storage. It respects `.gitignore`, the secret-file denylist, `jarvisLearn.excludePaths` and `jarvis.index.excludePaths`. Binary and large files are skipped, and file, chunk and total size caps apply. The index updates when files are saved, created or deleted. It never leaves your machine. Rebuild it with **JARVIS: Rebuild workspace index**.

## Workspace learning

**JARVIS: Build project profile** writes `.jarvis/project-profile.json` (naming, formatting, frameworks, folder patterns). View and edit it as you like. The profile is added to chat context locally. **JARVIS: Send project profile to JARVIS** sends it as one *pending* learning item with no source code. Nothing is learned until the owner approves it in Studio.

## Learning capture (JARVIS Learn)

Unchanged from earlier versions: transcripts, commits, terminal commands, error-to-fix pairs and file saves are redacted and sent as pending episodes with the ingest key. Use **JARVIS: Pause/Resume capture** and **JARVIS: Show pending episodes**. The settings are under "JARVIS Learn (capture)".

## Settings

| Setting | Default | |
| --- | --- | --- |
| `jarvis.url` | `http://127.0.0.1:3000` | Must be http on 127.0.0.1, localhost or [::1]. Anything else is refused. |
| `jarvis.model` | empty | Optional model to request. Empty lets JARVIS choose. |
| `jarvis.index.enabled` / `jarvis.index.useForChat` | true | Local index and its use in chat. |
| `jarvis.index.excludePaths` | [] | Extra paths to keep out of the index and every request. |
| `jarvis.agent.maxFixIterations` | 3 | Fix attempts per failing command (1 to 5). |
| `jarvis.org.organizationPath` / `jarvis.org.configurationPath` | empty | Locations of the organization repository and the Configuration policies. If empty, the extension looks in and next to the workspace folders. |
