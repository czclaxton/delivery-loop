---
description: Deliberately reload context for this project - read the resume note, check git state, and give a short report of what is next, what is due soon and what needs attention now
---

Give the user a proper "catch me up" for this project, beyond whatever context the session-start
hook already injected automatically. Do the following:

1. If `RESUME-PROMPT.md` exists at the project root, read it in full.
2. Run the dloop helper from the session-start message with `git-facts` in the project.
   Establish what's actually true right now from git — but keep two kinds of state separate,
   because they do not have the same source of truth.

   **Local state** — working tree, staged changes, current branch, what commits exist locally.
   `git status` and `git log --oneline -10` are authoritative here. Treat this as the source of
   truth over the resume note if they disagree; the note may be stale.

   **Remote state** — what a branch on the server contains *right now*. `git status` is not
   authoritative here, and neither is `git fetch`. The `up to date with origin/X` line is read from
   local remote-tracking refs, which may be stale by seconds or by days, and a `fetch` that prints
   nothing is indistinguishable from a `fetch` that had nothing to return. Ask the server directly:

   ```
   git ls-remote origin refs/heads/<branch>
   ```

   and compare that hash against `git rev-parse <branch>`.

   **Scope the query to match the claim.** `refs/heads/<branch>` answers about *that branch only*
   and is silent about every other ref — and a filtered query that returns exactly what you asked
   for is indistinguishable from a complete picture, which is the same trap as the empty `fetch`.
   Any repo-wide claim ("nothing new has been pushed", "no new branches", "no one has opened
   anything") requires the unscoped form:

   ```
   git ls-remote --heads origin
   ```

   Two reporting rules follow from this, and they matter more than remembering to run the command:

   - Never repeat `git status`'s `up to date with origin/X` as if it were a statement about the
     remote. If you have not run `git ls-remote`, you do not know, and saying nothing is correct.
   - A *negative* claim about a remote — "nothing new has been pushed", "that branch hasn't moved",
     "no one else has touched it" — requires server evidence before you make it. Negatives are the
     dangerous direction: a stale positive prompts someone to go look, a stale negative stops the
     investigation entirely. This is worst at session start, which is exactly when this command
     runs and when a collaborator's push is most likely to have just landed.
3. If the resume note references other directories as related working state (e.g. a companion
   repo), check them too — same split as step 2: `git status` for their local state, `git ls-remote`
   before asserting anything about what their remotes contain.
4. Report. Reconcile the resume note against what git actually shows; don't just restate the file.
   Where a claim rests on server state, say so; where you checked only locally, don't dress it up as
   more. The user should get what they need at a glance and ask for the rest, so the report is
   short, in sections and bullets, never a block of prose.

   **The report is these sections, in this order, and nothing else.** Leave out a section with
   nothing in it.
   - **What's next:** the single next action, one or two bullets, in plain words that make sense to
     someone who doesn't remember the project. A project term goes in parentheses after the plain
     description ("one list of the board's open questions (the "gap register")"). Don't tell the
     user how to start it ("say go"); they know.
   - **Due soon:** only what needs the user in the next 3 days, grouped by date: the date as a bold
     bullet, each item a sub-bullet. Then one summary line, **Later:**, for anything further out
     worth knowing (renewals, decisions, a trial ending), in plain words with dates. Dated reminders
     or alerts from session-start hooks go here, each once: under its date if within 3 days,
     otherwise in the Later line. Items a resume note says to "raise at the next session" are not
     report items: raise them in conversation once the report is answered, one at a time.
   - **Now:** a line under Due soon, only when one exists: work that exists only on this disk (never
     committed or never pushed), git disagreeing with the note, an unexpected remote change, a
     blocker on the next action, a check that could not run. One line each. These are never left
     out or folded into a count.

   **Never in the report unless the user asks:** internal IDs (use plain words instead), a done
   list, the steps of the next action, what was checked, undated open decisions, your own
   bookkeeping that needs nothing from the user. When they ask in their own words ("what's waiting
   on me?", "what did you check?"), answer that part only. No closing question unless something
   truly needs their answer before work can start.

   Example:

   > **What's next**
   > - Pull the open questions from the design board into one list (the "gap register"). Then
   >   check which ones the research already on file answers, before searching for anything new.
   >
   > **Due soon**
   > - **Dec 1**
   >   - Check the billing page for the real charge date, then decide renew or pause.
   > - **Later:** plan decision (by Dec 11), and the trial ends Dec 6 (keep, tune or revert).
   >
   > **Now**
   > - 60 files in the archive exist only on this disk (never committed, no remote).

If no resume note exists, say so plainly and ask the user what they'd like to work on, rather than
guessing.
