# pi-durable conformance suites

**Question.** pi-durable is growing toward hosts that pick their own pieces: where tools run (`ExecutionEnv`: the local machine, or another machine through the `pi-env` daemon that 1.0.4 introduced) and where state lives (`Storage`: memory, JSONL, SQLite, and on main a Cloudflare Durable Object adapter). pi ships conformance suites that define what each implementation must do. Do all the shipped implementations pass them, and how do the suites grow?

**What the experiment does.** It runs `createEnvConformance` and `createStorageConformance` from `@earendil-works/pi-durable/testing` with plain `node:assert` assertions against:

- `NodeExecutionEnv` (local), and `RemoteExecutionEnv` from `@earendil-works/pi-env` talking to the daemon binary the package ships, started on this machine over a pipe instead of over SSH (`lib/pi-env.ts`);
- `MemoryStorage`, the JSONL storage, and the SQLite storage (`node:sqlite`).

Each case gets a fresh temporary directory. `snapshot.json` lists the case names of both suites and, per implementation, how many passed and which failed with what message.

## Findings (pi 1.0.4)

| Implementation | Result |
|---|---|
| NodeExecutionEnv | 24/24 |
| RemoteExecutionEnv (pi-env daemon) | 24/24 |
| MemoryStorage | 23/23 |
| JSONL storage | 23/23 |
| SQLite storage | 23/23 |

The env suite covers the interfaces added in 1.0.3 rather than basic file I/O: bounded binary reads, paged directory listings, `watch()`, argv `exec`, and windowed output. 1.0.4 added three `watch()` cases (symlinked files, overlapping recursive targets, a directory replaced at the same path). The storage suite covers atomic commits, cursors and pagination, fork history, tasks, submissions, and document history.

## Changed in 1.1.0

The storage suite grew from 23 to 24 cases with `scans tables in either ID order and continues a cursor in its order`; all three storages pass 24/24, the env suite is unchanged. It comes with the new `order` field on conversation, entry, task, and submission scans, a breaking change for `Storage` implementations ([#10546](https://github.com/earendil-works/pi/issues/10546), commit `4dd2af42c`):

> `Storage` implementations must honor the new `order` field of `ConversationQuery`, `EntryQuery`, `TaskQuery`, and `SubmissionQuery`, and continue a cursor in the order it was returned with.

The case checks that a cursor carries its order (the next query may omit it) and that reusing a cursor in the other order throws. Drafted by the [release analyst](../../analyst/README.md) on the tracking PR; quotes checked against the source.

## Changed in 1.4.0

The storage suite grew from 24 to 25 cases with `stores and scans sleeping tasks by status`; all three storages pass 25/25, the env suite is unchanged. Tasks gained a `sleeping` status, which replaces `TaskRuntime.sleep()` (commit `f75b3240a`). A sleeping task holds no invocation, survives restarts, and resumes at its checkpoint once the Harness clock reaches `until`. The case stores a sleeping task, scans for it by status, then replaces it with a running one and checks the scan no longer returns it.

Storages had to admit the status. SQLite does it with a schema migration that rebuilds the task table, and it is one-way:

> A migrated database cannot be opened by 1.3.0 or earlier, so a deployment cannot roll back past this release.

Drafted by the release analyst on the tracking PR; quotes checked against the source.

## Changed in 1.5.0

The storage suite grew from 25 to 32 cases; all three storages pass 32/32. Four of the new cases cover the new `Storage.commit()`, which takes a group of commits (breaking for `Storage` implementations):

> `Storage.commit()` stores a group of commits in one call: `commit(batches, receive, context)` resolves with a `CommitResult` (`{ stored, refused? }`) and replaces `commit(writes, adopt, context)`. Each batch is one atomic commit with its own seq, checked against the state the batches before it left.

When one batch is refused, the batches before it are stored and none after it. The other new cases: a commit is received once before `commit()` resolves, and never a refused one; `continue` submissions (`submit({ type: "continue" })`, a run without a user message) have no entry and are never queued; a creation and a change of one document in one commit are refused. In the env suite, `watch stops reporting once closed` became `... once stopped`, since `FileWatcher.close(context)` is now `stop(context)`.

## Changed in 1.6.0 and 1.8.0

The storage suite went from 32 to 33 cases in 1.6.0 and back to 32 in 1.8.0; all three storages pass every case, and the env suite is unchanged (24).

- **Added in 1.6.0**: `round-trips sleeps on signals, any waits, and wakes` (commit `473515f9c`, "suspendable work: signals, tools that park, gates, hook tasks"). It stores and reads back the new task shapes: a sleep on signals with `until` optional, a wait with `policy: "any"`, and a woken task's `state.wake`. The changelog:

  > A sleep may wait for signals (`{ status: "sleeping", signals, until? }`) and ends at whichever comes first; a wait may use `policy: "any"` to resume once one task in `on` ends.

  1.6.0 also bumps `pi.tool` to version 4 and `pi.generation` to 3: "a database written by this version is not meant to be opened by an older Harness".
- **Removed in 1.8.0**: `keeps indexed string identities lossless` (commit `21b2e786c`, "store indexed strings as plain text"). Indexed strings (task kinds, submission request IDs, document kinds and keys) were stored as JSON string literals to keep lone UTF-16 surrogates lossless, so a hand-written query had to say `kind = '"pi.tool"'`. The commit found none in a scan of 343 stores; they are now plain text, and SQLite migrates to schema version 3. A migration refuses a stored value with a lone surrogate or NUL.

## Watch on upgrades

- New case names in `suites` show what pi now requires of every environment or storage.
- A failing case on one implementation is a regression of that implementation, or a suite change it has not caught up with.
- The Cloudflare Durable Object storage (`openDurableObjectSqliteStorage`, released in 1.1.0) cannot run here, since it needs a Durable Object, so it is not covered.

Source (v1.0.4): [`packages/durable/src/testing`](https://github.com/earendil-works/pi/tree/v1.0.4/packages/durable/src/testing), [`packages/env/README.md`](https://github.com/earendil-works/pi/blob/v1.0.4/packages/env/README.md).
