# pi-durable: official examples as a regression baseline

**Question.** Do the behaviors the pi-durable README promises (busy inboxes, subagents that outlive their call, compaction) keep working across releases?

**What the experiment does.** It runs three examples copied from pi v1.0.0 (`examples/`, MIT, imports changed to the published packages) with the faux provider and records their printed output. It also records the usage the faux provider reports (`faux-usage`), which decides when 25-compaction compacts; see [the faux usage probe](#faux-usage-probe).

## 20-inbox: submissions while a conversation is busy

| `submit()` | Behavior |
|---|---|
| default (`followUp`) | queued; starts the next run when the current one answers |
| `whenBusy: "steer"` | queued; placed after the current tool round and joins the running work |
| `{ type: "write" }` | appends an entry without asking the model |
| `whenBusy: "reject"` | throws `ConversationBusy` |
| `submission.abort()` | withdraws a queued submission (`unanswered`, reason `aborted`) |

This is the "N clients can steer one conversation" part of pi-durable: every client submits to the same inbox document.

### Changed in 1.2.0: display-only writes no longer queue

| | 1.1.0 | 1.2.0 |
|---|---|---|
| inbox while busy | `10 followUp, 11 steer, 12 write` | `10 followUp, 11 steer` |
| transcript start | `pi.user, pi.assistant, app.note, ...` | `pi.user, app.note, pi.assistant, ...` |

The example's note is a write of only `kind` and `data`. 1.2.0 appends such a write at once, even while the conversation is busy, instead of holding it in `pi.inbox` until the next turn boundary ([#10407](https://github.com/earendil-works/pi/issues/10407), commit `e6b9a6af5`, `isDisplayOnly()` in `harness/inbox.ts`). It changes nothing the model sees, so a chat message shows as soon as it is sent. A queued reset still holds it back. Intended.

## 23-subagent-background: subagents on SQLite

Subagents are conversations owned by a task. They can be spawned, steered, stopped, and listed, report their answers back, and survive a restart, all on `openNodeSqliteStorage`.

### Changed in 1.2.0: every `subagent` tool result is empty

```diff
   subagent spawn reader "Summarize the plot of Moby Dick."
-  → Started reader.
-OK. Started reader.
+  → 
+OK. 
```

1.2.0 renamed `ToolExecutionResult.content` to `output` (breaking). The example's tool still returns `content`, which the Harness now ignores, so each result is the tool's streamed output, which is empty (`harness/tool.ts`: `result.output === undefined ? reported.output.snapshot() : ...`).

This is not only our copy: pi's own `test/examples/23-subagent-background.ts` was not updated either and returns `content` at v1.2.0 through v1.5.0, so the official example prints the same empty results. TypeScript does not catch it: the `reply` helper's object also has an optional `details`, which overlaps `ToolExecutionResult`, so the weak-type check passes. A tool returning a literal `{ content }` with nothing else does fail to compile (pi-lab's analyst did).

The copy is kept as upstream has it, so the snapshot records the broken output; a diff back to `Started reader.` will show when upstream fixes the example.

### Changed in 1.4.0: document definitions need `checkpointWhen`

1.4.0 requires an explicit `checkpointWhen` predicate on every `defineDoc()` and `defineDocFamily()` definition (breaking, commit `5c1736f82`). The predicate decides when a change is stored as a full base instead of a delta; `() => false` keeps every change a delta. The tracking run, before the copy was migrated, showed what an old definition does: it fails at its first write, not at load time, because `validateDefinition()` checks only `version` and the commit path now calls `change.definition!.checkpointWhen(...)` (`session/transaction.ts`). Every `subagent send` ended in `[error] change.definition.checkpointWhen is not a function`, and the `reader:` reports disappeared. Type checking catches it too (`npm run check` failed on the `Subagents` definition).

The copy now carries `checkpointWhen: () => false`, the same line the commit added to pi's own example, and its output is identical to 1.3.0. The tool results are still empty: pi's example still returns `content` at v1.4.0.

### Changed in 1.5.0: migrated to pi-schema and `Conversation.watch()`

1.5.0 broke the copy twice; the output is unchanged once it is migrated:

- pi-ai no longer exports TypeBox's `Type` (commit `6536f8012`); tool parameters are any JSON Schema. The `subagent` tool's schema now uses `@earendil-works/pi-schema` (`obj`, `oneOf`, `opt`, `str`, `bool`).
- pi-durable removed `watchEvents()` and its `AgentEvent` types ([#11327](https://github.com/earendil-works/pi/issues/11327)): "A renderer renders state instead of assembling it from events". The example prints new entries from `Conversation.watch()` instead.

The copy is now pi's v1.5.0 `22-subagent-background.ts` with only the imports changed. The tool results are still empty: that file still returns `content`.

## 25-compaction: unlimited conversation length

The model's context shrinks after each summary while stored entries only grow: nothing is deleted. Three triggers are meant to appear: background compaction near the threshold, manual `compact()`, and compaction after a context-overflow error followed by one retry.

### Changed in 1.0.2: the overflow retry no longer happens in this example

| Step | 1.0.0 | 1.0.2 |
|---|---|---|
| First threshold compaction | after the 4th question | after the 3rd question |
| "Summarize the plan" (the provider rejects it once as too long) | `answered`, after an **overflow** compaction and one retry | **`model_error`**, no retry |

Cause, verified: 1.0.2 (`70eceaade`, "persist provider session identities") gives every conversation a stable `sessionId` (a new `pi.provider` document, which also shifts the IDs in 20-inbox by one) and passes it to model requests. With a `sessionId`, pi-ai's **faux provider** simulates prompt caching, and its usage counts newly written prompt tokens twice, in both `input` and `cacheWrite`:

```
no sessionId : input=1002 cacheRead=0    cacheWrite=0    -> prompt counted as 1002
sessionId    : input=1002 cacheRead=0    cacheWrite=1002 -> prompt counted as 2004
sessionId    : input=105  cacheRead=1002 cacheWrite=106  -> prompt counted as 1213 (real: 1107)
```

Durable decides when to compact from that usage, so it compacts too early, and the run ends in `model_error` instead of an overflow compaction and retry (why the retry is skipped was not traced). Patching only that accounting in a copy of pi-ai 1.0.2 (`input = promptTokens - cacheRead - cacheWrite`) makes the example's output identical to 1.0.0, line for line. Real providers are not affected; the faux provider is what pi's own tests and examples run on. Reported upstream as [#11301](https://github.com/earendil-works/pi/issues/11301).

Still the case in 1.1.0 through 1.4.0: the run still ends in `model_error`. Fixed in 1.5.0 (below).

### Fixed in 1.5.0: the overflow retry is back

With the faux fix ([the faux usage probe](#faux-usage-probe)), the first threshold compaction comes after the 4th question again, and "Summarize the plan for my partner" is `answered` after an **overflow** compaction and one retry, as on 1.0.0.

This also confirms why the retry was skipped from 1.0.2 to 1.4.0. A generation compacts and retries on an overflow only if it has not compacted yet (`compacted` absent, spec section 8.3). The inflated usage made that last question cross the blocking threshold first, so its generation had already compacted (the old output shows a `threshold` summary first) and the overflow failed it with `model_error`.

### Changed in 1.3.0: the system baseline leads the context after a compaction

Same messages and entry counts; only the place of the system message in the model context moved:

| Context after | 1.2.0 | 1.3.0 |
|---|---|---|
| "Any museums?" | summary, assistant, user, assistant, user, **system**, assistant | **system**, summary, assistant, user, assistant, user, assistant |
| "Summarize the plan" (`model_error`) | summary, assistant, user, **system** | **system**, summary, assistant, user |

Problem: providers treat only a leading system message as the initial prompt and tool set. After a compaction that keeps an assistant message, the baseline `pi.system` entry written for the next run followed the kept history and the new input, so Anthropic and OpenAI Codex requests carried it as a mid-conversation system message and had no initial prompt or tool set. Context derivation (`leadWithSystem()` in `harness/context.ts`) moved a system message to the front only when user messages alone preceded it:

```ts
// 1.2.0
const index = messages.findIndex((message) => message.role !== "user");
if (index <= 0 || messages[index]!.role !== "system") return messages;
```

1.3.0 identifies the baseline (the first `pi.system` entry after the head marker) and always moves it to the front; other system messages after an assistant message stay in place ([#10904](https://github.com/earendil-works/pi/issues/10904), commit `5713c9507`). Intended fix. The faux provider sends no real request, so this example only shows the order; [midconvo-requests](../midconvo-requests/NOTES.md) shows how a provider serializes a leading versus a mid-conversation system message.

## Faux usage probe

Two requests to the faux provider, the second extending the first, once without and once with a `sessionId`. With a `sessionId` the faux provider simulates prompt caching. `promptCounted` is `input + cacheRead + cacheWrite`, the prompt size Durable derives from usage to decide when to compact. It was a separate experiment (`faux-usage`) until it was folded in here.

| Request (with `sessionId`) | 1.0.2 to 1.4.0 | 1.5.0 and later |
|---|---|---|
| first (1002-token prompt) | input 1002, cacheWrite 1002, prompt counted **2004** | input 0, cacheWrite 1002, prompt counted **1002** |
| second (1107-token prompt) | input 105, cacheRead 1002, cacheWrite 106, prompt counted **1213** | input 0, cacheRead 1002, cacheWrite 105, prompt counted **1107** |

Without a `sessionId`, `input` is the whole prompt (1002, then 1107) in every release. Before 1.5.0, tokens written to the simulated cache were counted in both `input` and `cacheWrite`; providers such as Anthropic report them in one field only. It surfaced in 1.0.2, when Durable started passing a stable `sessionId` (`70eceaade`); the faux code is older. Reported upstream as [#11301](https://github.com/earendil-works/pi/issues/11301), fixed in 1.5.0 (`f3fa8bd92`, "do not count faux cache writes as input tokens"): while caching is simulated, every prompt token is a cache read or a cache write, and `input` is 0.

If 25-compaction changes, check this probe first: a change here moves every threshold compaction.

## Not included

`21-late-join` (a client attaching mid-run gets a snapshot, then only deltas) is deterministic locally but depends on streaming chunk timing, so it is left out of the snapshot to avoid flaky tracking. Run it from the pi repo:

```bash
node --conditions=source --experimental-strip-types packages/durable/test/examples/21-late-join.ts
```

Upstream renumbered its examples after 1.4.0 (`b9fb2b854`): 20-inbox is now `19-inbox.ts`, 23-subagent-background `22-subagent-background.ts`, 25-compaction `24-compaction.ts`. The copies here keep their v1.0.0 names.

Source (v1.0.0): [`packages/durable/test/examples`](https://github.com/earendil-works/pi/tree/v1.0.0/packages/durable/test/examples), [`README.md`](https://github.com/earendil-works/pi/blob/v1.0.0/packages/durable/README.md) sections "Busy Conversations" and "Compaction".
