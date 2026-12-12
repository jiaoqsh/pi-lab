# Codemode sandbox

**Question.** pi's `codemode` tool lets the model write a JavaScript script that calls other tools. What is the sandbox, how does a call cross from the script to the host, and how do scripts fail?

**What the experiment does.** It drives `CodemodeSandbox` from `@earendil-works/pi-codemode` directly with fake tools (one returns 5000 issues after 1 s) and records how each scenario ends. No model is involved.

## Findings (pi 1.0.0 to 1.10.0)

| Scenario | Result | Why |
|---|---|---|
| Two 1 s calls in `Promise.all` | Done in about one call's time; 10,000 rows filtered to a 2-line summary | Calls are promises the host runs concurrently; only the script's output reaches the model |
| `store()` then `load()` in a later execution | `storeWrites` returned, read back next time | The sandbox keeps no state; the host persists writes (pi appends a `codemode-store` session entry) |
| `tools.Notify` (the tool is `notify`) | until 1.8.0: `Did you mean tools.notify?`. 1.9.0: calls `notify` | `tools` is a `Proxy`; since 1.9.0 a name that differs from exactly one member only in case and punctuation is that member (below) |
| `tools.notif` (typo) | `Did you mean tools.notify?` | The proxy suggests members that contain the name or are contained in it |
| Uncaught error after a successful call | Output before the error is kept; the call is not undone | Tool calls are real side effects |
| `typeof process`, `fetch`, `setTimeout` | all `undefined` | QuickJS compiled to wasm, no Node APIs |
| `await new Promise(() => {})` | Fails immediately, no timeout wait | With no timers and no pending call, nothing can ever settle it |
| `while (true) {}` | `kind: timeout` | Host sets a `SharedArrayBuffer` flag polled by the VM's interrupt handler, then terminates the worker |
| Allocate until it breaks | `InternalError: out of memory`, host unaffected | `memoryLimitBytes` (pi uses 256 MB) |
| `JSON.stringify(tools.x())` without `await` | **`"{}"`, no error** | A promise serializes to `{}` |
| `const tools = 1` | until 1.7.0: `SyntaxError: invalid redefinition of parameter name`. 1.8.0: returns `1` | The script was the body of `async (tools, console) => {…}`; 1.8.0 lets a local declaration shadow the global (below) |
| `Array.prototype.toJSON = …` | 1.0.4: ignored, `JSON.stringify([1, 2])` is `"[1,2]"`. 1.0.2: the patch took effect (`"patched"`) | 1.0.4 freezes built-ins before the script runs; per pi's changelog such patches could crash the host and leave `execute()` unsettled ([#10444](https://github.com/earendil-works/pi/issues/10444)). The crash itself was not reproduced here |
| A tool whose schema has `$ref: "#/$defs/%E0"` | declared as `item?: unknown` | 1.5.1 renders a malformed reference as `unknown`; before, rendering threw `URIError` and failed every script once such a tool was callable ([#11803](https://github.com/earendil-works/pi/issues/11803)) |
| `console.log(NaN, Infinity, -Infinity); throw NaN` | output `NaN Infinity -Infinity`, error `NaN` | 1.5.1 prints them as `text()` does; before, they printed as `null` ([#11901](https://github.com/earendil-works/pi/issues/11901)) |

## How it works

```
script: tools.x(args)
  -> prelude: new Promise, stored in `pending` by id; bridge("call", id, name, json)
  -> worker thread: postMessage({ type: "call" })          QuickJS VM lives here
  -> host: tool.execute()                                   main thread, the real tool
  -> postMessage({ type: "result", id }) -> settle(id) -> executePendingJobs() -> stalled() check
```

Every execution gets a fresh worker and VM; the compiled wasm module is shared by structured clone. Arguments and results cross as JSON strings.

Source (v1.0.0): [`runtime/worker.ts`](https://github.com/earendil-works/pi/blob/v1.0.0/packages/codemode/src/runtime/worker.ts), [`runtime/prelude-source.ts`](https://github.com/earendil-works/pi/blob/v1.0.0/packages/codemode/src/runtime/prelude-source.ts) (`caller`, `guard`, `stalled`), [`runtime/host.ts`](https://github.com/earendil-works/pi/blob/v1.0.0/packages/codemode/src/runtime/host.ts), and pi's wiring in [`extensions/codemode/execute.ts`](https://github.com/earendil-works/pi/blob/v1.0.0/packages/coding-agent/src/extensions/codemode/execute.ts).

## The missing-await gap

The `missing-await-stringify` and `declare-tools-variable` rows matter in practice: in [e2e-mcp-discovery](../e2e-mcp-discovery/NOTES.md) DeepSeek runs that used codemode wrote `searchTools(...)` without `await` and got `{}`, or named a variable `tools` and got a SyntaxError.

- **The description.** pi 1.0's prompt shrink (commit `6f1072cc0`) removed "resolves to" and `await searchTools(query)` from the codemode tool description. pi 1.1.0 put the `await`s back ([e2e-mcp-discovery](../e2e-mcp-discovery/NOTES.md#history-the-missing-await-ab-test): 13/20 runs serialized a promise before, 0/20 after).
- **The sandbox.** A promise still serializes to `"{}"` with no error (this scenario, unchanged through 1.10.0). A local patch that makes `Promise.prototype.toJSON` throw an "add await" hint fixed recovery in one turn; it was not upstreamed (low impact).
- **`const tools`.** Fixed in 1.8.0 (commit `771a327f9`, [#11878](https://github.com/earendil-works/pi/pull/11878)): "a local declaration now shadows the global like any other name". It had cost about half of the DeepSeek runs a turn with either description.

## Changed in 1.9.0

`tools.Notify({ text: "hi" })` now calls `notify` instead of failing with `Did you mean tools.notify?` (commit `3b308631d`). The pi-codemode changelog:

> A member that differs from exactly one member only in case and punctuation is that member: `tools.Bash` calls `tools.bash`, as models trained on other harnesses write it, instead of failing with "Did you mean".

The commit message gives the reason: Claude models write Claude Code's tool names, and on one of pi's evals 5 of 8 runs failed on `tools.Bash`. The call is recorded under the tool's real name (`notify:ok`).

A real typo still fails, so `typo-in-tool-name` now uses `tools.notif`; the old script became `tool-name-in-other-case`. The hint after the suggestion changed too: it no longer names `searchTools()`, which a host may not have, but `api("<name>")` when the host declares `api` and `ALL_TOOLS` otherwise (this experiment declares no `api`).

## Changed in 1.8.0

`declare-tools-variable` now succeeds: `const tools = 1; return tools;` returns `1` instead of failing with `SyntaxError: invalid redefinition of parameter name`. The pi-codemode changelog:

> Fixed scripts that declare `const` or `let` named `tools` or `console` (`const tools = await searchTools(...)`) failing with `SyntaxError: invalid redefinition of parameter name` before they ran; a local declaration now shadows the global like any other name

## Watch on upgrades

Added in pi 1.0.4: the `patch-builtin` scenario, after pi froze built-ins. Added on 1.8.0: `badRef` in the declarations and the `non-finite-output` scenario, for two 1.5.1 fixes. Added on 1.10.0: `tool-name-in-other-case`, split from `typo-in-tool-name`.

The `missing-await-stringify` and `declare-tools-variable` scenarios change if pi improves these errors. Any change to the error texts, the timeout mechanism, or the declaration rendering shows up in `snapshot.json`.
