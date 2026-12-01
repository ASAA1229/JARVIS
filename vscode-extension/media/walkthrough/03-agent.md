# Agent mode: plan, review, approve

Switch the chat to **Agent**. Describe a task; JARVIS returns a plan and file changes.

- Each file opens in VS Code's diff editor. Nothing is written until you accept it (per file or all at once).
- Every command it wants to run needs your approval, one at a time, and runs in a normal VS Code terminal.
- If a test or build fails it can try a fix, a few times at most, asking again before each command.
- Secret and excluded files (`.env`, keys, `Token.txt`...) are never read or changed.
