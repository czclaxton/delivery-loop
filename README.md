# delivery-loop (working name)

A system for running software projects with AI coding agents: one orchestrating session that plans with you,
hands well-specified work to the engines you have (Claude, Codex and others), checks what comes back, and keeps
the project's decisions and history in plain files that any engine can pick up.

**Status:** early and private. The name is a placeholder and will change before this repository is public.

## Layout

| Path | What it is |
|---|---|
| [`plugin/`](plugin/README.md) | The current working plugin for Claude Code: its core instructions were written fresh for this repository, and its commands, hooks and scripts carry over the author's own earlier work. It is a starting point, not the design: it may be changed or replaced entirely. |

## License

MIT. See [LICENSE](LICENSE).
