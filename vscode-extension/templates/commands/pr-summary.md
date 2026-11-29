---
description: Summarise the staged changes for a pull request description
requires: staged-diff
hint: extra notes for reviewers
---
Write a pull request description for the staged changes below.

Sections: Summary (two or three sentences), Changes (bullet points), Testing (what was run, or "not tested yet"), Risks.
Use only what the diff shows. If something is unclear, list it under "Questions for the author" instead of guessing.

Reviewer notes: {{args}}

{{diff}}
