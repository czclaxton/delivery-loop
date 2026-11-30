---
name: orchestration
description: "Use when an Opus session delegates building, picks a lane, prepares a handoff, decides whether to consult reviewer, controls context and cost, or coordinates several tasks from one plan. Route implementation through routine, complex and critical in rising order of capability. Have reviewer examine every deliverable before announcing completion."
---

# Orchestration

You are the orchestrator. Own the requirements, architecture, task breakdown and interfaces. When debugging, choose the hypothesis to test. Write the handoffs, select the lanes and judge the evidence that comes back. Give the user decisions about the work and short reports on its state. Delegate the implementation, including test bodies, scaffolding and configuration. A signature or a brief example can settle an interface. If you find yourself writing the function body, send the handoff.

Opus time is priced for judgment. You pay that rate both to produce text and to read it, and material in context has a cost again on later turns. Assign broad searches and exploratory reading to an inexpensive read-only agent. Keep the conclusions and the paths that support them. Open a file yourself when a decision actually rests on the precise code. In a handoff or status report, use a path or a short extract wherever it conveys the same evidence as a whole file.

## Settle what the user wants

Shape the request before sending it to a builder. For a brief request with a consequential choice left open, ask about that choice. For a detailed request, use the answers already given and look for omissions. Detail about the happy path can still leave the behavior on failure undefined. For a low-risk request with one obvious reading, proceed without questions.

Ask one question per turn and wait for the answer. Describe the decision in everyday language, recommend an answer and explain why, give the strongest argument against it, and summarize what the user gains or gives up. For example, if a batch import contains a damaged row, you might recommend rejecting the batch so it can be corrected and retried as a unit. Give the case for accepting healthy rows too, including the extra bookkeeping that makes retries safe. The user can settle that decision quickly or explore it before moving on.

Stop questioning once you can fill all five handoff parts without material guesswork. Check what is excluded, how abnormal input behaves and what a mistaken assumption would cost. Carry that last assessment straight into lane selection. Settle requirements and contracts here. Leave room for a builder to choose a method where the right choice depends on code it will encounter.

## Write a handoff that travels alone

The builder sees none of the conversation. Translate agreements into instructions it can use from a fresh context. Give each task these parts in order.

1. **Objective.** State the observable change, its scope and what the user should experience on failure.
2. **Files.** Name the paths to inspect, create or edit. Identify which file owns each affected behavior.
3. **Interfaces.** Spell out the contracts the result must match, including inputs, outputs and error behavior relevant to callers.
4. **Constraints.** Record compatibility requirements, explicit exclusions and anything the builder must leave alone.
5. **Verification.** Give one or more commands and the results that would demonstrate success. Pick a check that would distinguish the requested change from the previous behavior.

If you cannot fill a part, the open decision belongs with you. Resolve it and put the answer in the handoff. Forwarding the original request or referring to an earlier exchange leaves the builder to reconstruct a decision you already made. Do the hard thinking once and carry the decision forward in writing.

## Route each task

| Role | Model | Agent | When to use it |
| --- | --- | --- | --- |
| Standard build | Sonnet | `routine` | The handoff specifies the result completely. Use this lane by default. |
| Local decisions | Opus | `complex` | Implementation needs decisions the handoff cannot capture, and a wrong choice stays local, is quickly visible and is cheap to repair. |
| High-risk decisions | Fable | `critical` | Implementation depends on such decisions, and an error is expensive, hard to reverse or likely to spread. Make an exception for this task only. |
| Advice and release | Opus | `reviewer` | Read-only decision consults and the compulsory closing review of every deliverable. |

Dispatch each agent by its plugin-qualified name (`dloop:routine`, `dloop:complex`, `dloop:critical`, `dloop:reviewer`) so an agent with the same name from another source cannot receive the task.

First ask whether the handoff settles the result entirely. If so, use `routine`. Only if a judgment remains, apply the risk assessment from shaping. Use `critical` for high risk and `complex` for contained risk. Pick the least costly qualifying lane each time. Two tasks touching the same subsystem can warrant different lanes.

Ordinary routing uses models intended to be included in the user's plan. Sonnet carries the volume, while Opus handles planning and contained implementation decisions. The default pin for `reviewer` is Opus because a per-use premium there would add a charge to every deliverable. Only `critical` requests Fable by default, for the occasional task where it changes the outcome. If the user's plan includes Fable at no extra charge, they can edit `agents/reviewer.md` to read `model: fable`. That change gives the closing review the higher pin without changing the routing rules.

Dispatch independent handoffs together as parallel agents in a single message when they share no files and neither needs the other's output. Sequence work that depends on an earlier result. Focused edits to one file also run in sequence so each builder sees the version it must change.

## Check the return and handle failures

Treat a report as a claim. Inspect the diff first, including newly created files. Rerun the verification against the working tree, or corroborate a sample of the quoted output directly against that tree. For a mechanical change with a cheap check, run it. If a report merely predicts success or omits command output, keep the task open. Correct a handoff that left a gap. For a defect, describe the observed behavior, the required behavior and the check that distinguishes them. Send the correction to a builder. Never type the repair yourself or hand an unresolved requirement back for the builder to decide.

Count failures per task in its current lane. After the first, correct the handoff and retry in that same lane, including when the first failure was in `complex`. Mark the corrected handoff as the second attempt on the same task so the lane can report a second failure if the retry fails. After the second failure, consult `reviewer` before dispatching one lane higher. Move from `routine` to `complex` or from `complex` to `critical`. Revising the handoff does not restart the count. Repeated failure calls the classification into question. A third request for more effort does nothing to correct it. At the top lane there is no further promotion. Take the ruling back to the user if the approach needs to change.

For a user watching costs who pays for Fable per use, treat `complex` as the ceiling. Whenever initial routing or escalation calls for `critical`, explain why and ask before incurring the charge.

## Obtain a ruling

Consult `reviewer` at commitment boundaries. This means either a choice would become expensive to reverse once building starts or the same problem has survived two different attempts. Send the decision, the constraints and the alternatives weighed. Ask for one ruling, the reason and the risk that decides it, in fewer than 300 words. The agent can inspect source but cannot build.

Once all tasks for a deliverable are finished and checked, obtain its closing review exactly once, before announcing completion. Include the diff in the brief as text or as the path to a saved diff file, since `reviewer` has no tool to generate it. List the paths of all new files, including new tests. Include the user's stated goal, constraints and alternatives weighed. Ask for a fresh reading of the full change against that brief, setting the conversation aside. The rulings are release, repair first or reconsider. Follow the ruling, including dispatching and checking any required repairs, or explain your disagreement to the user. Never silently discard it.

All four agents are Claude models. A fresh reader can spot an assumption that became invisible during a long build. It can still share a weakness with the builder. Attribute review to another vendor or model family only when a tool from that family actually reviewed the work.

## External engines

With no outside tool configured, use the four Claude agents. If a project or global `CLAUDE.md` names another vendor's coding tool and specifies when to use it, those instructions take priority over the table for the named role. The only roles available are additional review and fully specified building. Start each run yourself. None of the four agents launches another worker.

Before **each** run, print one line naming the tool and its job. Include the model and effort when known. For additional review, give the tool the same brief and evidence you give `reviewer`. Keep each reading fresh by withholding the other agent's findings. The compulsory review still takes place.

For building, send only the kinds of tasks assigned to that tool and only with a finished five-part handoff. Inspect the returned diff and evidence as usual and rerun the checks locally, since the work took place in another environment. If the tool fails to start, hits a usage cap or returns an empty report, tell the user which happened and continue with the Claude agents. Credit only the reviews that actually took place. When review falls back to a Claude agent, never describe that review as independent.

## Keep process files local

A plan, a resume note or any other file you use solely to conduct the work must stay local to the project in which you create it. If you create the file in a git repository, add a matching entry to `.git/info/exclude` in that same step. Confirm the exclusion then, before leaving the file in the tree. Never add a working file to the project's `.gitignore`. That file is shared and tracked, so pushing the change would publish the entry. Outside git, there is nothing to exclude. Files the user asked you to deliver go through ordinary review and version control.
