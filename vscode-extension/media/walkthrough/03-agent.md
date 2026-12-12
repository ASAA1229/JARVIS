# Agent mode: plan, review, approve

JARVIS works in the current VS Code workspace folders. To include another project, run **JARVIS: Add project folders to workspace...** and choose it in the folder picker. Use `/git-diff` in chat to see the active repository's current status and staged/unstaged tracked-file changes.

Switch the chat to **Agent**. Describe a task; JARVIS returns a plan and file changes.

- The default review opens one combined before/after diff for the whole task, then asks once before applying. You can instead review each file separately; nothing is written until you accept.
- Every command it wants to run needs your approval, one at a time, and runs in a normal VS Code terminal.
- If a test or build fails it can try a fix, a few times at most, asking again before each command.
- Secret and excluded files (`.env`, keys, `Token.txt`...) are never read or changed.
