---
description: Sweep session findings, write a resume note for this project, and prepare for /clear
allowed-tools: Bash(node:*), Bash(git:*), PowerShell(node:*), PowerShell(git:*), Read, Write, Edit, Agent
---

Run every helper and git command in this procedure as one single command per tool call (no `;`, `&&` or variables), with the Bash tool where it exists.
Prepare this session to be cleared. Do the following, in order.

First run the dloop helper from the session-start message with `unmark` from the project root.
Continue only if it exits 0 and prints `unmarked=` or `none`. Otherwise use the incomplete ending
in step 6.

## 1. Check whether delivery-loop (working name) testing mode is active

Run the dloop helper from the session-start message with `testing-status`.

Before writing any record or running the filing script, check whether there was an earlier user
request in this session. When the current wrap-up is the first request, leave the note alone, skip
filing and marking, and reply only: **Wrap-up incomplete: no session work to wrap. Clearing now would lose no session work.**
Apply this guard whether testing mode is on, off or invalid.

**If it prints `testing=off`:** skip the sweep and filing.

**If it prints `testing=on` and `valid=no`:** report the invalid pointer as an unresolved filing stop.

**If it prints `testing=on` and `valid=yes`:** use the reported `lessons` path. Call its parent
the **Notes directory** and write `records/` beside the configured file.
The step-2 script finds the repo, checks its branch and remote, and commits; you only write the
record file. Use a private, dedicated Notes repo: testing mode authorizes direct default-branch
pushes, including on existing installations; it does not open lesson PRs.

Review this session for friction or successes specifically about the **delivery-loop (working name) plugin
itself** (routing decisions, agent behavior, spec quality). Describe the orchestrator's behavior,
project-agnostically; omit the project's substance, identifiers, and business logic. Only log
something that recurred, or was notable/severe enough to justify logging alone. Don't log routine,
uneventful use.

### Receipts and anonymization

**No receipt, no record.** Each finding needs evidence a later reader can use to confirm the claim:

- The exact command or action and the output showing the result, excerpted and anonymized.
- Before/after artifact text, or a quoted line with an explanation of what was wrong.
- Counts together with how they were counted.
- A persistent public source (URL or public-repo commit), with what it shows.

Embed the evidence itself or the persistent public source in `receipt`. Saying "verified",
"confirmed", or "I checked" is not evidence. A session ID, private link, or local log pointer
is not a receipt. If evidence cannot be retained safely, skip the finding. Count findings dropped
for lack of a safe receipt and report that count (including zero) in the wrap-up reply.

Anonymize the whole record, including receipts and prose, while keeping the mechanism visible:
project names → `[project]`; client/company names → `[client]`; people → their role (e.g.
`[developer]` or `[user]`); file paths → `[path]/<basename>` only when the basename matters and is
safe, otherwise `[path]`; private-system URLs → `[private-url]`. Include no session IDs, actual
project paths, or secrets. Keep command and code shapes only as minimal anonymized excerpts needed
to show the orchestrator's behavior; do not copy project code or substance. Public-source URLs may
remain only if they disclose no private context.

### Record format

Search existing `records/` first, using headings and `class`, and read likely matches for the same
mechanism. Also consult legacy `pending-lessons/` fragments and `lessons.md` where relevant; leave
them unchanged. A repeat with nothing new is an `occurrence`, linked to the earlier ID or legacy
fragment filename. A finding with new information is `new`; link a related earlier record when
applicable, otherwise use `recurrence_of: none`. Each repeat still needs its own receipt.

If no finding clears the bar with a safe receipt, write no new file; still run step 2 to recover
earlier pending records. Otherwise, write one new `records/<YYYYMMDD-HHMMSS>.md` per wrap-up,
containing one or more records. Use **UTC** for the filename timestamp and each record's date;
the timestamp in every ID must equal its containing file's timestamp. Create
`records/` if needed; never overwrite an existing file (choose a fresh timestamp on collision).
Use a short, generic level-four Markdown heading (`####`) per record, then a fenced YAML block
followed by at most five lines of prose: what happened, what it cost, what would have prevented it.
Never append to `lessons.md`. The fields for a `new` record are:

| Field | Value / rule |
|---|---|
| `id`, `date`, `kind` | `L-<YYYYMMDD-HHMMSS>-<n>` (stable, never reused; n starts at 1), `YYYY-MM-DD`, `new` or `occurrence` |
| `plugin_version` | Running dloop version from the session-start stamp |
| `recurrence_of` | Earlier record ID, legacy fragment filename, or `none` |
| `class` | One class from the fixed list below, or `other: <name>` (quote this YAML value) |
| `polarity`, `severity` | `failure` / `success`; `low` / `medium` / `high` (high = wrong result reached the user, or work lost) |
| `caught_by` | `user` / `reviewer` / `cross-family` / `self` / `check` / `luck` / `not-caught` |
| `cost` | Rough minutes or rework rounds |
| `engines` | Quoted comma-separated string of `provider-model (effort)` entries, e.g. `"provider-model (high), provider-model (unknown)"`; `unknown` if unavailable |
| `module` | The v2 module this informs: `Interviewer`, `Planner`, `Orchestrator`, `Router`, `Workers`, `Reviewer`, `Scribe`, `Maintenance`, `Auditor`, `Human`, `Docs`, `Other`; use `Other` if unsure |
| `receipt` | Required evidence as above; use a YAML block scalar for multiline excerpts |
| `refutes`, `refuted_by` | Earlier/later record ID, or `none`; link claims shown false |

An **`occurrence`** contains only `id`, `date`, `kind: occurrence`, `plugin_version`, `recurrence_of`, `receipt`,
`caught_by`, and one-line `what_differs` (`nothing` is allowed). Do not repeat the full narrative.
For a refutation, the new record's `refutes` is authoritative. Set the earlier record's
`refuted_by` too if it is in this same new file; otherwise report its ID for the periodic audit
to fill in the backlink. Do not edit or stage older files in this sweep. A missing `refuted_by`
backlink does not invalidate a refutation.

Fixed classes: `false-success` (exit 0 / empty / inert check), `brief-carries-false-fact`,
`report-overclaims`, `handoff-lost-or-wrong`, `scope-or-permission-mismatch`, `routing-wrong-lane`,
`review-missed-defect`, `review-caught-defect`, `stale-state-or-fact`, `concurrency-conflict`,
`tooling-or-harness-fault`, `user-correction`, plus `other: <name>`. Only a periodic audit extends
the fixed list.

Two invented, generic examples from separate files: the first in `records/20260102-100000.md`,
the occurrence in `records/20260103-110000.md` refers to it:

#### Empty check reported as a pass

```yaml
id: L-20260102-100000-1
date: 2026-01-02
kind: new
plugin_version: 0.2.0
recurrence_of: none
class: false-success
polarity: failure
severity: medium
caught_by: reviewer
cost: 5 minutes
engines: unknown
module: Reviewer
receipt: |
  Command: check-runner --path [path]
  Output: "0 tests collected; exit 0". Report: "All tests passed."
refutes: none
refuted_by: none
```
The orchestrator treated an empty check as proof. Rework took five minutes; require a test count.

#### Empty check repeated

```yaml
id: L-20260103-110000-1
date: 2026-01-03
kind: occurrence
plugin_version: 0.2.0
recurrence_of: L-20260102-100000-1
receipt: |
  Command: check-runner --path [path]
  Output: "0 tests collected; exit 0". Report: "All tests passed."
caught_by: self
what_differs: Self caught the empty check before the final report.
```

## 2. File and recover pending records

When testing status was on and valid, write any eligible record file using section 1, then run
this step even if no new file was written.
If an earlier pending record lacks a real receipt, tell the user; do not delete or edit it.
Do not adopt modifications to tracked records. Review the whole record for anonymization too:
a clean heuristic scan cannot prove it is safe or that its receipt supports the claim.

Run `node` with **the lesson-filing script path given in the session-start message**, quoted as
one argument, followed by the same `--config-dir "<absolute path>"` as the dloop helper. When
you wrote a record file for this wrap-up, also pass `--new-record <YYYYMMDD-HHMMSS.md>` with its
basename. If the session-start path is missing, use
`"$CLAUDE_PLUGIN_ROOT/scripts/file-lesson-records.js"`. Report a stop if it is unavailable.

The script reads the testing pointer in the active Claude config folder, resolves the Notes repo and its
`records/.scan-terms`, recovers pending files and unpushed record commits, scans their contents,
fetches the actual default branch, and files only eligible records with fixed commit messages.
It checks every outgoing commit and scans the committed blobs before pushing. It permits one
fetch, rebase, and push retry after a rejection when only eligible record commits are outgoing.
It preserves unrelated staged and dirty work; those edits can prevent synchronization or retry.
Never stage, commit, rebase, or push Notes records by hand, and never override a script stop.

The private term list is `records/.scan-terms`, one client/project name per line; the user creates
it. Never invent, print, or publish its contents. If it is absent, the script reports
`term scan not run: no list` and the other secret, path, email, and UUID scans still run: relay that
line in the final summary and continue. Do not stop or ask the user for the list during wrap-up.
The script never prints a matched term or record text, only filenames and matching line numbers.
Relay its status lines verbatim, including missing-list notices and every unresolved stop.
Exit 0 means the reported operation succeeded; a nonzero exit means filing needs attention.

**On a hit in this session's own file, re-anonymize the flagged lines and rerun the script.**
Ask the user only about lines you believe are false positives; show filenames and line numbers,
never the matched private text. Resolve those lines safely and rerun; do not bypass the scanner.
For an earlier pending file, report the flagged lines for correction. A failed scan cannot be waived.
On `INVALID RECORD` for this session's own file, correct its format and rerun the script.
A blocked untracked record does not prevent other clean records from filing; a blocked committed
record prevents publishing the outgoing history containing it. Keep pending files for a later retry.

Report whether stopped work is uncommitted or committed but not pushed; never claim it was filed.
Keep unresolved stops in the wrap-up reply, **immediately above the final line** in step 6,
together with the dropped-for-no-safe-receipt count (including zero).
An unresolved filing stop still permits preparing the handoff and saving the note. It prevents
recording wrap-up in step 6.

## 3. Prepare the handoff

Read the existing `RESUME-PROMPT.md` at the root of the current project in full before updating it.
Treat overwriting a handoff note as a merge, not a write. Carry every thread in the existing note
forward, or state explicitly in the new note that it was deliberately closed. Never drop a thread
silently. A second run in the same session updates the existing note with the work since the last
run. Do not append everything or rewrite from memory. If no note exists, draft one.

The note should let a fresh session with no memory of this conversation pick up exactly where this
one left off. Cover, briefly:
- What's actually been decided and done, versus what's still open or in progress
- The single next concrete action, stated plainly
- Anything a fresh session would otherwise have to re-derive or re-litigate

Keep it tight — this is a working note for the next session, not a report for a reader.

## 4. Collect Git facts and the release stamp, write the note, and run the handoff check

From the project root, run the dloop helper with `git-facts`, then with `stamp`. If either
command fails or its output is missing, leave the existing note alone and use the incomplete ending.

Write the merged draft to `RESUME-PROMPT.md` at the project root. Copy the full `git-facts`
block verbatim into the note. Start the first line with this run's version and commit from
`stamp` and its `written_utc` value (do not run any other command to get the time), using this format.

`dloop <version> (<commit>) · written <UTC ISO> · branch facts from dloop git-facts`

Name a branch only if `git-facts` printed it now. The start-of-session git summary, including
any 'main branch' line, is not evidence. If there is no remote HEAD, say the default branch is unknown.

If the user's global or project `CLAUDE.md` requires a handoff check at wrap-up, run it on
the written `RESUME-PROMPT.md`. Address any findings and report in one line what ran and
whether it passed. If the user's instructions allow skipping it, say "skipped" and why. If
there is no such instruction, say "no handoff check configured". A required check that fails
or does not run prevents recording wrap-up in step 6.

## 5. Exclude the note

After finalizing the note, run the helper with `exclude RESUME-PROMPT.md` from the project root
and relay its line. Exit 0 with `excluded=` confirms exclusion. Exit 0 with `not-git` also
completes this step outside a Git repository.

## 6. Record wrap-up and tell the user whether to clear

Do not run `mark-wrapped` if lesson filing has an unresolved stop or a required handoff check
failed or did not run. Before recording wrap-up, confirm all of these conditions for this run.

- Lesson filing, when on, had no unresolved stop.
- Any required handoff check passed.
- `git-facts` and `stamp` succeeded.
- The note was written, contains the full Git facts block, and its first line matches the stamp and the format in step 4.
- `exclude` succeeded with `excluded=` or `not-git`.

Only then run `mark-wrapped --note "<absolute note path>"` from the project root as the last
wrap-up action. Always let the helper write the marker. End with exactly one of the lines
below. Use the success line only if `mark-wrapped` succeeded and printed `marked=`.

**Wrapped up: run /clear now.**

**Wrap-up incomplete: <what did not run>. Clearing now would lose <what>.**
