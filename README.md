# delivery-loop (working name)

A system for running software projects with AI coding agents: one orchestrating session that plans with you,
routes each task by risk to the engine best suited to it (Claude, Codex, Grok), checks what comes back before
you review it, and keeps the project's decisions and history where any engine can pick them up.

**Status:** early, in progress. "delivery-loop" is a working name and will change.

## Where it stands

| | |
|---|---|
| **Goal** | The system described above, across several engines. |
| **In this repository today** | A working Claude Code plugin (`plugin/`) that plans with you, routes build work across three Claude model tiers by risk, and has a reviewer check every deliverable before the session reports it done. |
| **Not here yet** | Routing to Codex and Grok, and the shared project store. Both are being designed and are the next pieces to build. |

## Layout

| Path | What it is |
|---|---|
| [`plugin/`](plugin/README.md) | The current working plugin for Claude Code: its core instructions were written fresh for this repository, and its commands, hooks and scripts carry over the author's own earlier work. It is a starting point, not the design: it may be changed or replaced entirely. |

## License

MIT. See [LICENSE](LICENSE).
