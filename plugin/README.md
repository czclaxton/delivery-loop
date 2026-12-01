# delivery-loop (working name)

Use your Opus session to plan a change and judge the result. The session hands implementation to a building agent chosen for that task. Once the diff and verification evidence check out, `reviewer` reads the finished deliverable before the session calls it done.

This is an unofficial personal tool with no affiliation with or endorsement from Anthropic. Claude, Sonnet, Opus and Fable are names belonging to Anthropic. They appear here only to identify the models behind the lanes.

## Where it works and what it costs

You need Claude Code and access to at least one Claude model. Per-subagent model routing is available only in Claude Code, across its CLI, desktop app, VS Code and web surfaces. The claude.ai chat product does not support this plugin.

| Job | Default model | Agent | When your session uses it |
| --- | --- | --- | --- |
| Standard build | Sonnet | `routine` | The handoff settles every decision. Most work goes here. |
| Local judgment | Opus | `complex` | The code calls for choices the handoff cannot capture. A mistake stays local, shows up quickly and costs little to repair. |
| High-risk judgment | Fable | `critical` | The implementation depends on those choices and a mistake would be costly, hard to reverse or widely felt. This is an exception for one task. |
| Advice and release | Opus | `reviewer` | Gives advice before an expensive commitment or after two unsuccessful attempts. Reviews every finished deliverable. Has read-only access. |

Routine edits forgo the most expensive model’s judgment and save its per-call cost. You still get a stronger builder when an implementation choice matters. A fresh reader can catch assumptions made during the build, though weaknesses shared by all four Claude agents can survive review.

## Install and make your first request

In your shell, add the marketplace before installing the plugin.

```sh
claude plugin marketplace add czclaxton/delivery-loop
claude plugin install dloop@dloop
```

Inside Claude Code, run setup once and switch the session to Opus.

```text
/dloop:setup
/model opus
```

Setup writes a relay in `~/.claude/commands/` for each available short name and keeps existing relays for this plugin. If another file owns a name, setup preserves it, reports the conflict and skips that name. Use `/wrap-up` and `/catch-up` after setup claims their names.

Try “Add a subtotal to the invoice preview and check an empty invoice.” The bundled `orchestration` skill defines routing, cost controls, handoffs and checks. Your session settles open requirements, writes the handoff, selects a lane and checks the returned diff and evidence. It addresses the ruling from `reviewer` before reporting completion.

The agent cannot see your conversation. Give it **Objective**, **Files**, **Interfaces**, **Constraints** and **Verification**, in order, covering the change, paths, contracts, limits and commands that demonstrate success.

To make this the standing workflow for a project, paste the following instruction into its `CLAUDE.md`.

> Follow the orchestration skill for every build in this project. Plan here, delegate each implementation task with a complete handoff, verify the returned changes and obtain the closing review before reporting completion.

You can also name a coding tool from another vendor in your `CLAUDE.md` and give it a role. Assign it additional review alongside `reviewer`, or specify which fully defined building tasks it should take. Your session prints a notice before every run. See “External engines” in the orchestration skill. [Orchestration skill](skills/orchestration/SKILL.md#external-engines)

For updates, refresh the marketplace first and then the plugin.

```sh
claude plugin marketplace update dloop
claude plugin update dloop@dloop
```

## Plan, pause and resume

Run `/dloop:plan` to turn a request into a five-part spec. It asks about one decision per turn and may ask nothing when the request is clear. By default it saves `PLAN.md` in the project root, or uses a destination you name. If an existing plan at the destination covers unrelated work, it keeps that plan and writes a separate `PLAN-<short-task-slug>.md` file. The saved plan is excluded locally through `.git/info/exclude` in a git repository.

If you break off early or required facts are unavailable, the command identifies the gaps and labels anything saved as incomplete. If writing or excluding the file fails, it tells you what failed and shows the spec in chat without claiming a successful save. Planning ends with the spec. Routing, building and the closing review happen when you take up the work.

Run `/wrap-up` before `/clear`. It always updates `RESUME-PROMPT.md` in the project root, merging the current state into any existing note and keeping it local through `.git/info/exclude`. If your instruction files call for a wrap-up check on the note, it runs that check. With testing mode off, that is the full extent of the work. The reply ends by telling you to run `/clear`.

This is the one manual habit to keep. A `SessionStart` hook can remind you at the next start if you cleared without wrapping up. A clear cannot be intercepted, so the reminder is only a safety net. Ask for `/catch-up` whenever you want a project briefing. It reads the resume note if present, inspects actual git state and summarizes open items and the next step.

Process files stay local to each project. In git repositories the plugin uses `.git/info/exclude`, keeps those files out of commits and adds nothing to the shared `.gitignore`. Files you asked it to deliver go through ordinary review and version control.

## Testing mode

Testing mode is opt-in and starts off. Check or change it inside your session.

```text
/dloop:testing-mode status
/dloop:testing-mode on
/dloop:testing-mode off
```

The command manages `~/.claude/dloop-testing.md`. Its single line is the absolute path to a `lessons.md` file inside your notes directory. You may manage that line by hand. Use a dedicated private notes repository because enabling the mode authorizes direct pushes to its default branch without pull requests. An existing configuration from an earlier version gets the behavior below after updating.

An enabled wrap-up looks for recurring or notable findings about the plugin's own behavior that have evidence safe to retain. If none qualify, it creates no new record. Otherwise it collects the qualifying findings in one anonymized `records/<YYYYMMDD-HHMMSS>.md` beside the other records, relative to the folder containing `lessons.md`. It never appends to `lessons.md`.

The bundled script scans, commits and pushes records, retrying any still pending from earlier sessions. Create a private `records/.scan-terms` with one client or project name per line and never publish it. Without that file, the script runs the other scans and reports that it skipped the term scan.

A scan hit or other stop leaves the affected records pending. If the push is blocked, nothing from that push was published. The reply tells you what was actually filed, what was held back, whether pending records are uncommitted or committed and unpushed, and how many findings lacked safe evidence and were dropped. The resume note is still written.

## Change a role's model

Roles are separate from subscriptions. Each file under `agents/` has a line starting with `model:`. Point it at a model your account offers. The ordinary lanes default to widely available models. Keeping the compulsory closing review on Opus avoids adding a premium charge per deliverable. Only `critical` requests Fable by default, as a deliberate exception outside ordinary routing. If you pay per use, you can reserve it or keep those tasks in `complex`.

Raising the `reviewer` pin is the most valuable single change if, and only if, your plan includes a stronger model at no extra charge. If that model is Fable, set the model line in `agents/reviewer.md` as shown below.

```yaml
model: fable
```

Claude Code loads agent files from `~/.claude/plugins/cache/`. A cache edit disappears without warning on `claude plugin update`. For a durable change, fork the repository and install from your fork, or wait for plugin settings. The manifest format supports user values that survive updates, but this plugin declares none yet.

When a pin seems ineffective, check `CLAUDE_CODE_SUBAGENT_MODEL` first. That environment variable takes priority over a `model` value on the individual call, followed by the agent file's frontmatter and finally the session model. If your account lacks the pinned model, Claude Code quietly substitutes the session model without an error. Check your plan and pins if results seem ordinary. Also inspect `~/.claude/settings.json`. A global `"model": "opusplan"` drops the session to Sonnet after planning, just as delegation starts. Set `"model": "opus"` to keep the session on Opus.

## License

MIT.
