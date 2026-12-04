# Project awareness and learning

JARVIS builds a **local keyword index** of your workspace (it respects `.gitignore` and never reads secret files) so answers can use code from other files. The index stays on your machine.

**Workspace learning** derives a *project profile* (naming, formatting, frameworks, folder layout). You can view and edit it in `.jarvis/project-profile.json`. Sending it to JARVIS creates a **pending** item; nothing is learned until the owner approves it in Studio.

Add your own slash commands as `.jarvis/commands/<name>.md` with a short front-matter block and a prompt template.
