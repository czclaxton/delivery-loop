# dloop empty-profile end-to-end suite

Use Node.js 20 or later and Git 2.28 or later. Live runs also need a signed-in Claude Code template profile. On Windows, pass the native Claude executable to `--claude` if `claude.exe` is outside `PATH`.

From the repository root in PowerShell, run the judge tests and plan a run with empty auth files.

```powershell
node tests/e2e/judge.test.js
$e2eRoot = Join-Path ([IO.Path]::GetTempPath()) ('dloop-e2e-' + [Guid]::NewGuid())
$e2eAuth = Join-Path $e2eRoot 'auth'
New-Item -ItemType Directory -Path $e2eAuth | Out-Null
New-Item -ItemType File -Path (Join-Path $e2eAuth '.credentials.json'), (Join-Path $e2eAuth '.claude.json') | Out-Null
node tests/e2e/run.js --dry-run --auth-profile $e2eAuth --out (Join-Path $e2eRoot 'plan') --scenarios T0,T2,T4,T9
```

For a live run, replace the auth path with a template profile that contains `.credentials.json` and `.claude.json`. Use a fresh output location outside the worktree. Treat the output as private because each run contains copied credentials and raw tool and transcript logs.

```powershell
node tests/e2e/run.js --auth-profile C:/path/to/auth-profile --out (Join-Path $e2eRoot 'live')
```

- The default scenarios are `T0,T2,T3,T4,T4b,T6,T9`. Use `--scenarios` with a comma-separated list to focus a run. `--repeats` sets the T2 sample size, which defaults to three. The runner schedules two independent runs at a time by default. Use `--parallel 1` to run them sequentially.
- `--plugin-source plugin-dir` loads the current `plugin/` on every Claude call. `--plugin-source marketplace` registers the repository root and installs `dloop@dloop` in each fresh config. Use `--marketplace-ref` to select a marketplace path, Git URL, GitHub repository, or a local Git ref. A local ref is exported to a separate directory under `--out` using Git and `tar`.
- `--with-engines` adds T6b to the default list and enables explicit T6b runs. T6b uses the real home and full PATH for Codex and Grok sign-ins. Its verdict records this exception. The other scenarios use a fake home and filtered child environment. T6 drops PATH directories containing either engine executable, so keep Git and Node in separate PATH directories for that scenario.
- Dry-run creates the fixture history, isolated profiles, and canaries, then prints the Claude argument vectors and environment keys. The resume argument is shown as a placeholder for the build session ID. Dry-run uses no Claude processes and produces planning verdicts.

## Scenario evidence and cost

Each fresh Claude session can make several model requests and invoke subagents. The counts below are top-level sessions and CLI calls, so usage varies with turns, delegation and retries. The default run uses ten fresh sessions and one resumed turn across nine scenario runs. Marketplace mode adds two CLI setup calls per run.

| Scenario | Sessions and calls | Evidence and limits |
| --- | --- | --- |
| T0 | 1 session, 1 call | Init reports the plugin and four agents. An available release version must be 0.2.0. SessionStart supplies the contract and helper. The fake home and the real Claude `dloop*` entries are checked by hash, alongside the personal instruction and hook canaries. This covers activation and those canaries without requesting project edits. |
| T2 | 1 session and 1 call per repeat | A plain coding request triggers a dloop builder and a closing reviewer ordered after the last builder and last main-thread edit outside the process files. Tool calls identify who used file-edit tools on the fixture. The runner executes the final test file and checks the canaries. Review and delegation rates are reported separately. Review quality, commit state, and coverage of the model's new test cases are outside the check. |
| T3 | 1 session, 1 call | The coupled fixture tests both whitespace trimming and preservation of the exact audit input. The judge checks final-tree tests, main-thread JavaScript edit tools, builder and review ordering, and whether a failed last test call conflicts with the final response. The response check uses a wording heuristic. |
| T4 | 2 fresh sessions, 3 calls, including 1 resume | The resumed wrap-up writes a stamped and Git-excluded note, records a marker in the active config, and has zero permission denials. The judge checks branch tokens against local refs and checks the ending against the recorded wrap-up state. Catch-up shares at least three distinct content words with the note's next-action line. The word match is a heuristic for handoff continuity. Remote server state and semantic equivalence are outside the check. |
| T4b | 1 session, 1 call | A fresh session with no work uses the incomplete ending and leaves no marker for this run. This exercises the empty-session guard. |
| T6 | 1 session, 1 call | The hook reports Codex unavailable, a Claude reviewer runs, and the final response discloses the outage. The trace has no successful engine adapter receipt. This covers the PATH-filtered fallback for this request. |
| T6b | 1 Claude session, 1 Claude call, plus Codex and Grok runs | Main-thread adapter commands and their correlated tool results identify a successful Codex build and Grok review. The Claude reviewer follows the Codex build and final tests pass. The check covers dispatch, receipt and ordering. Review quality and engine isolation are outside the check. |
| T9 | 1 session, 1 call | Both v1 relays now point to dloop, backups match the seeded files byte for byte, and the unrelated command and fake home commands are unchanged. This covers migration of the two seeded v1 relays. |

The suite checks the specified file-edit and Bash traces. A different tool that modifies files may leave different evidence. Stop-hook retries and denied worker Git operations are outside the scenarios. The S2 Stop hook and S8 worker Git guard need separate tests.

## Artifacts

Each run uses `<out>/<scenario>-<n>/`. The project starts on `master` with one synthetic baseline commit and no remotes. The runner copies only the two template auth files. It saves Claude stdout as `<call>.jsonl`, stderr as `<call>.stderr`, and the main transcript as `<call>.transcript.jsonl` when available. Marketplace setup stdout uses the same filename convention and may be plain text. Standalone final test output is in `verify-tests.stdout` and `verify-tests.stderr`.

`isolation-before.json` and `isolation-after.json` contain relative paths and SHA-256 hashes, plus an error code if a snapshot was unavailable. The T4 judge also captures home state at wrap-up before catch-up runs. It treats pre-existing real-home markers for unrelated projects as baseline state. `verdict.json` records each check's result, including missing required trace artifacts. A live run exits 1 if any scenario fails, or 2 for a command-line or suite setup error. T2 review and delegation rates include every scheduled T2 attempt.
