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

Setup writes a relay in the active Claude config folder for each available short name and keeps existing dloop relays. If another file owns a name, setup reports the conflict and preserves the file. Use `/wrap-up` and `/catch-up` after setup claims their names.

If you are moving from `claude-orchestrator`, run `/dloop:setup` after installing; it replaces the old relays and keeps backups. To roll back, run the session-start helper with `restore-v1-aliases`.

Try “Add a subtotal to the invoice preview and check an empty invoice.” The bundled `orchestration` skill defines routing, cost controls, handoffs and checks. Your session settles open requirements, writes the handoff, selects a lane and checks the returned diff and evidence. It addresses the ruling from `reviewer` before reporting completion.

The agent cannot see your conversation. Give it **Objective**, **Files**, **Interfaces**, **Constraints** and **Verification**, in order, covering the change, paths, contracts, limits and commands that demonstrate success.

Session start automatically supplies the orchestration workflow, release stamp, helper, engine availability and settings. For requests that change project files, the session loads the orchestration skill, delegates implementation and gets a closing review.

The Stop hook streams the main-thread transcript and checks for a closing review after the last build in the turn. It counts builder dispatches, adapter calls with `--role build` or `--role=build`, and file edits with absolute paths inside the project. Only the exact names `PLAN.md` and `RESUME-PROMPT.md` at the project root are exempt. A review counts when a `dloop:reviewer` dispatch whose description starts with “Closing review” returns a matching result without a tool error. If a review is missing, the reminder asks the session to get one for finished work or explain the delay in one short line without repeating the last reply or question. With session state, another reminder in the same turn requires new build events since the last block and a missing closing review.

The hook waits silently while a background command or agent from this session is running. Task notifications and peer messages keep the turn open, so the next stop with no jobs running can still trigger the reminder. A new message from a person starts a new turn and drops any deferred reminder. Metadata, compaction summaries and tool results do not start turns. The hook ignores jobs without a usable start time and stops waiting after 60 minutes measured against the newest transcript timestamp. A missing completion can delay the reminder until then. The hook misses shell edits, editor saves and writes from other sessions, and skips transcript lines larger than 2 MB. An unreadable transcript or other internal error allows the stop and is logged to `hook-errors.log` in the dloop state directory.

If a dloop worker's Bash hook supplies its agent type, a guard denies listed Git and GitHub write commands.

The orchestration skill routes available Codex and Grok runs through the adapter. Project or user instructions can guide engine selection. [External engines](skills/orchestration/SKILL.md#external-engines)

### Engine limits

On Windows, cancellation by the host can leave engine grandchildren running. The adapter attempts to terminate the process tree on its own timeout.

`status=ok` means the engine exited zero and wrote a non-empty output file. That file can contain an authentication or refusal message.

For updates, refresh the marketplace first and then the plugin.

```sh
claude plugin marketplace update dloop
claude plugin update dloop@dloop
```

## Plan, pause and resume

Run `/dloop:plan` to turn a request into a five-part spec. It asks about one decision per turn and may ask nothing when the request is clear. By default it saves `PLAN.md` in the project root, or uses a destination you name. If an existing plan at the destination covers unrelated work, it keeps that plan and writes a separate `PLAN-<short-task-slug>.md` file. The saved plan is excluded locally through `.git/info/exclude` in a git repository.

If you break off early or required facts are unavailable, the command identifies the gaps and labels anything saved as incomplete. If writing or excluding the file fails, it tells you what failed and shows the spec in chat without claiming a successful save. Planning ends with the spec. Routing, building and the closing review happen when you take up the work.

Run `/wrap-up` before `/clear`. It clears any existing wrap-up marker, files eligible lessons, and gets fresh Git facts and the plugin stamp before updating the project-root `RESUME-PROMPT.md`. It carries forward existing threads, runs any required handoff check on the written note, and excludes the note in Git repositories. The helper records wrap-up last, after the required checks succeed. It verifies the running plugin commit, the freshness of the note's timestamp and modification time, and the exact Git fact lines in a repository. The last line tells you whether wrap-up succeeded or what clearing would lose.

After a clear, the SessionStart hook consumes the marker for the current project or warns when it finds none. Ask for `/catch-up` whenever you want a project briefing. It reads the resume note if present, inspects Git state and summarizes open items and the next step.

Process files stay local to each project. In git repositories the plugin uses `.git/info/exclude`, keeps those files out of commits and adds nothing to the shared `.gitignore`. Files you asked it to deliver go through ordinary review and version control.

## Testing mode

Testing mode is opt-in and starts off. Check or change it inside your session.

```text
/dloop:testing-mode status
/dloop:testing-mode on
/dloop:testing-mode off
```

The command manages `dloop-testing.md` in the active Claude config folder. Its single line is the absolute path to a `lessons.md` file inside your notes directory. You may manage that line by hand. Use a dedicated private notes repository because enabling the mode authorizes direct pushes to its default branch without pull requests. An existing configuration from an earlier version gets the behavior below after updating.

An enabled wrap-up looks for recurring or notable findings about the plugin's own behavior that have evidence safe to retain. If none qualify, it creates no new record. Otherwise it collects the qualifying findings in one anonymized `records/<YYYYMMDD-HHMMSS>.md` beside the other records, relative to the folder containing `lessons.md`. It never appends to `lessons.md`.

The bundled script scans, commits and pushes records, retrying any still pending from earlier sessions. Create a private `records/.scan-terms` with one client or project name per line and never publish it. Without that file, the script runs the other scans and reports that it skipped the term scan.

A scan hit or other stop leaves the affected records pending. If the push is blocked, nothing from that push was published. The reply tells you what was actually filed, what was held back, whether pending records are uncommitted or committed and unpushed, and how many findings lacked safe evidence and were dropped. The resume note is still written.

## Plugin settings

Use Claude Code's plugin configuration to set `reviewer_model` to `opus` (default), `fable` or `sonnet`. Set `engines` to `auto` (default) or `off`. `codex_model` and `grok_model` default to the engine's own choice. `codex_effort` defaults to `medium` and also accepts `low`, `high` and `xhigh`. Claude Code 2.1.271 or later supports the manifest's option pickers.

When a pin seems ineffective, check `CLAUDE_CODE_SUBAGENT_MODEL` first. That environment variable takes priority over a `model` value on the call, followed by the agent file's frontmatter and finally the session model. If your account lacks the pinned model, Claude Code quietly substitutes the session model. Also check `settings.json` in the active Claude config folder. A global `"model": "opusplan"` drops the session to Sonnet after planning. Set `"model": "opus"` to keep the session on Opus.

## License

MIT.
