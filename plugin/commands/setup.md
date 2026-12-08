---
description: Create or migrate the short aliases for /wrap-up and /catch-up
allowed-tools: Bash(node:*), PowerShell(node:*)
---

Run the dloop helper from the session-start message with `setup-aliases`. It creates missing
aliases in the active Claude config folder, keeps current dloop relays, backs up and replaces
the original v1 relays, and preserves unrelated commands. Relay both result lines as printed.

To roll back the migrated relays on explicit request, run the same helper with
`restore-v1-aliases` and relay its result lines.
