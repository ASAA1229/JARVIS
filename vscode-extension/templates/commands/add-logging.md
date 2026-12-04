---
description: Add structured logging to the selection as a reviewable change
requires: file, selection
edits: true
hint: what should be logged
---
Add structured logging to the selected code in {{path}}, following the logging style already used in this project.

Rules: never log secrets, tokens, passwords or personal data; keep log levels consistent; do not change behaviour.
Return the change as one jarvis-edits block so it can be reviewed as a diff.

Focus: {{args}}

{{code}}
