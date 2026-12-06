# pi-durable: a tool that parks until a signal arrives

**Question.** pi-durable 1.6.0 added signals and tools that park: a tool waiting for the outside world (a CI webhook, a person's answer) returns `{ kind: "sleep", signals, until }` instead of a result, and the call holds no process until the signal arrives or the deadline passes. What happens to a parked call when its process dies, when the deadline passes while no process runs, when the signal comes too early, and when someone stops it?

**What the experiment does.** A `run_ci` tool (`replay: "safe"`) memoizes a build ID, records a trigger, and parks on the signal key `done` of `lab.ci-result` (`{ status: "passed" | "failed", logUrl }`) with a 2-hour deadline. Once woken, it runs again and answers from `api.readSignal()`. Every phase is its own process on one SQLite file; each appends what its tool code did to `events.log`. The host passes `onWake` (no timer of the Harness's own) and calls `resume()` once at open, as a host restarting after a crash would. The faux model calls `run_ci` once.

## Findings (pi 1.8.0)

| Scenario | Processes | Tool code that ran | Outcome |
|---|---|---|---|
| 1. parked, process dies, webhook later | park (exit 1), reopen, deliver | `execute` once to park; **nothing at reopen**; once more with `wake: signal` | `CI passed: https://ci/1` |
| 2. deadline passes while no process runs | park (exit 1), expire (clock +3 h) | park; once more with `wake: expired` | error result `CI build-main never reported`; the late webhook gets `closed` |
| 3. webhook arrives before the call parks | one process | park, with the signal already delivered; at once again with `wake: signal` | `CI passed: https://ci/early` |
| 4. stopped while parked | park (exit 1), stop | **`cancel` with the stored checkpoint** (`build-main`), in a process that never ran `execute` | `Tool run_ci was aborted`; submission `unanswered` |

What `harness.signal()` answered in scenario 1, in order:

| Signal | Answer |
|---|---|
| a payload that does not match the schema (`{ status: "green" }`) | `invalid`; the key stays open |
| the webhook | `delivered` |
| the same webhook again (a retry) | `duplicate` |
| a webhook after the call ended | `closed` |
| a signal to a task ID that does not exist | `not_found` |

While parked, `harness.wake()` is `{ active: false, at: <deadline> }`: no work can run, and the only reason to wake the process is the deadline. After the call ended, `at` is gone.

## How it works

Problem: a tool that waits for a webhook by awaiting a promise holds a process for hours and loses the wait when that process dies. durable-crash's answer, a replay-safe rerun, would start the wait over from the top, and nothing would tell the rerun that the webhook already came.

The park makes the wait data:

1. `execute()` returns `{ kind: "sleep", checkpoint: { buildId }, signals: [CiResult.key("done")], until }`. The tool task commits it as a sleeping state; the call's `pi.live` slot shows `sleeping` without output.
2. A sleeping task holds no invocation. Reopening the Harness and calling `resume()` runs nothing for it (scenario 1's reopen logged no event). Per the README this holds for a tool that is not replay-safe too; this tool is replay-safe, so that is not tested here.
3. `harness.signal(taskId, CiResult, "done", value)` validates the value against the schema, stores it in the task record, and wakes the task. The tool runs again with the same arguments, `api.wake` (`{ reason: "signal" }` or `{ reason: "expired" }`) and `api.checkpoint`; `api.readSignal()` returns `{ kind: "value", value }` or `{ kind: "expired" }`.
4. A value that arrives before the sleep on its key is kept, and the sleep wakes at once (scenario 3). Without that, a fast webhook racing the park would be lost.
5. A key serves one wait: a retry gets `duplicate`, a value for an ended task `closed`. A host answers both to the sender as final.
6. The deadline is a stored time on the Harness clock. A process opening after it, here with the clock 3 hours ahead, finds the sleep due at `resume()` and wakes the call with `expired`.
7. Stopping a parked call runs the tool's `cancel(args, api)` with the last park's checkpoint, in whatever process stops it, so external work (the CI build) can be cancelled without the process that started it.

What it does not do: authenticate senders. Anything that knows the task ID can signal it, so a real host checks the webhook's signature before calling `harness.signal()`. Values live in the task record; send a reference for anything large.

Compared with [durable-crash](../durable-crash/NOTES.md): there, a process dying mid-call either reruns the tool (`replay: "safe"`) or ends it `interrupted`. A parked call is neither: it is not running, so a restart has nothing to rerun or interrupt.

Source (v1.8.0): [`README.md`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/durable/README.md) sections "Signals" and "Tools that park", [`test/examples/40-tool-waits-for-webhook.ts`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/durable/test/examples/40-tool-waits-for-webhook.ts) (the same pattern, crashing inside one process), [`src/signals.ts`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/durable/src/signals.ts). Added in 1.6.0 (commit `473515f9c`); 1.6.1 made parks tagged (`{ kind: "sleep", ... }` instead of `{ sleep: { ... } }`).

## Watch on upgrades

- An event at `reopen` means a restart started running parked calls again.
- A change in the `harness.signal()` answers (for example an invalid payload consuming the key) changes scenario 1's table.
- `cancel` not running in scenario 4, or running without the checkpoint, means a stopped call can leak its external work.
