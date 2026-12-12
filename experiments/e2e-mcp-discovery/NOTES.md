# MCP tools the model cannot see: codemode vs tool_search

**Question.** By default pi does not declare MCP tools to the model. With `codemode` exposure (default) the model must find them from a script (`api()` since pi 1.9.0; before, `searchTools()` and `ALL_TOOLS`); with `deferred` exposure it loads them with `tool_search`. How do real models get there, and what does it cost?

**What the experiment does.** It runs the published `pi` CLI in an isolated config directory with [`fixtures/shop-mcp-server.ts`](../../fixtures/shop-mcp-server.ts), a dependency-free stdio MCP server (`list_orders` returns 3000 orders, `get_customer`). Seven runs in parallel: a lookup ("tier of customer C16") with each exposure on `deepseek-flash` and `deepseek-v4-pro`, plus a refund analysis over all orders.

## Findings (pi 1.0.0, 2026-10-03)

| Run | Turns | `{}` results | `const tools` errors | Correct | Cost |
|---|---|---|---|---|---|
| lookup, codemode, flash #1 / #2 | 5 / 4 | 1 / 1 | 1 / 0 | yes | $0.0017 / $0.0015 |
| lookup, codemode, v4-pro #1 / #2 | 6 / 5 | 2 / 1 | 1 / 1 | yes | $0.0075 / $0.0068 |
| lookup, tool_search, flash | **3** | 0 | 0 | yes | $0.0010 |
| lookup, tool_search, v4-pro | **3** | 0 | 0 | yes | $0.0039 |
| refunds, codemode, v4-pro | 10 | 2 | 0 | yes | $0.0388 |

- **tool_search takes the shortest path**: search, call, answer. The session shows the mechanism: after `tool_search` a system message with `toolsAdded: [mcp__shop__get_customer, mcp__shop__list_orders]` is appended, the same delta as in [midconvo-requests](../midconvo-requests/NOTES.md), so the next request declares them while keeping the cache.
- **codemode runs lose turns to two script mistakes**: `searchTools(...)` without `await` (the promise prints as `{}` with no error, so the model concludes nothing was found) and `const tools = …` (a parameter name of the script function). See [codemode-sandbox](../codemode-sandbox/NOTES.md) for the cause: the 1.0 codemode description no longer says these helpers are async.
- **Filtering pays off once the model does it**: in the refund run the model first returned the raw `list_orders` result (about 146k tokens, truncated to 10k with a warning), then filtered inside the script and returned a few hundred characters. Answer: $152,100 over 600 refunded orders; C16 and C36 tie at $19,575.

## Rerun on pi 1.10.0 (2026-12-12)

| Run | Turns | Prompt tokens, all turns (1.8.0 → 1.10.0) | Lookup | Correct | Cost |
|---|---|---|---|---|---|
| lookup, codemode, flash #1 / #2 | 3 / 3 | 8,187 / 8,246 → 7,754 / 7,747 | `api("mcp__shop")` | yes | $0.0008 / $0.0008 |
| lookup, codemode, v4-pro #1 / #2 | 3 / 3 | 8,504 / 8,535 → 8,050 / 7,992 | `api("mcp__shop")` | yes | $0.0049 / $0.0047 |
| lookup, tool_search, flash | 3 | 6,650 → 6,733 | `tool_search` | yes | $0.0008 |
| lookup, tool_search, v4-pro | 3 | 6,867 → 6,972 | `tool_search` | yes | $0.0030 |
| refunds, codemode, v4-pro | 5 | 42,675 → 55,981 | `api("mcp__shop")` | yes | $0.0268 |

pi 1.9.0 changed how scripts find tools: `api(...)` answers with a namespace's signatures, the `codemode` description is about a third as long, and the namespaces moved to a `codemode` section of the system prompt. In all five codemode runs the first script is `return await api("mcp__shop")`: the model takes the namespace's name from the prompt and reads all its signatures, where it searched by keyword on 1.8.0. No run used `searchTools()`, though it still works.

The path is as long as before (look up, call, answer), with 5 to 6% fewer prompt tokens per lookup; tool_search still uses fewer. No `{}` results and no `const tools` errors. The refund run still returned the raw `list_orders` result once (truncated) before it filtered inside the script; that is one run per version, so its higher token count says little. Costs depend on how much of the prompt hit DeepSeek's cache, so compare the tokens rather than the dollars.

## Rerun on pi 1.8.0 (2026-12-06)

| Run | Turns | `{}` results | `const tools` errors | Correct | Cost |
|---|---|---|---|---|---|
| lookup, codemode, flash #1 / #2 | **3 / 3** | 0 / 0 | 0 / 0 | yes | $0.0011 / $0.0011 |
| lookup, codemode, v4-pro #1 / #2 | **3 / 3** | 0 / 0 | 0 / 0 | yes | $0.0052 / $0.0051 |
| lookup, tool_search, flash | 3 | 0 | 0 | yes | $0.0009 |
| lookup, tool_search, v4-pro | 3 | 0 | 0 | yes | $0.0040 |
| refunds, codemode, v4-pro | **5** | 0 | 0 | yes | $0.0266 |

Both script mistakes are gone, and codemode now takes the same three turns as tool_search: search, call, answer. Three of the four lookup scripts (and the refunds script) still name the search result `tools`, as in `const tools = await searchTools("customer", { namespace: "shop" })`, and it now runs, because a local declaration shadows the global since 1.8.0; every search is awaited, because the description says so since 1.1.0 (both below). tool_search stays slightly cheaper per run (a shorter first prompt). The refund analysis halved from 10 turns to 5: the model still returned the raw `list_orders` result once (truncated), then filtered inside the script.

## History: the missing-await A/B test

The `{}` results above had a cause in pi's prompt. pi 1.0's prompt shrink (commit `6f1072cc0`) reduced the codemode globals to one line that no longer said which helpers are async:

> `ALL_TOOLS`, `searchTools(query, { limit?, namespace? })`, `describeTool(name)`, `describeNamespace(name)`: find unlisted tools, such as MCP tools.

A separate experiment (`codemode-await-ab`, October 2026, retired on 1.8.0) copied the published `pi-coding-agent`, changed only that sentence to write `await searchTools(…)`, `await describeTool(name)` and `await describeNamespace(name)`, and ran the C16 lookup 10 times per model and variant. It checked the description each model actually received.

| pi | Description | flash: runs with `{}` | v4-pro: runs with `{}` | Mean turns (flash / v4-pro) |
|---|---|---|---|---|
| 1.0.0 | published | 6/10 | 7/10 | 4.0 / 6.2 |
| 1.0.0 | with `await` | 0/10 | 0/10 | 3.4 / 4.5 |
| 1.0.2 | published | 8/10 | 8/10 | 4.0 / 5.7 |
| 1.0.4 | published | 8/10 | 5/10 | 4.4 / 5.8 |
| 1.1.0 | published, has `await` | **0/10** | **0/10** | 3.5 / 4.2 |

13 of 20 runs versus 0 of 20 on 1.0.0 (Fisher's exact test, p < 0.0001); all 40 runs answered correctly, so the cost was turns, not answers. GPT-5.6-sol through an OpenAI-compatible relay (Responses API) missed the `await` less often but the same way: 6/20 with the published 1.0.4 description, 0/20 with `await` (p = 0.02).

Reported upstream as [#10555](https://github.com/earendil-works/pi/issues/10555) with these numbers and fixed in 1.1.0 (`269121616`, "mark codemode lookup helpers as async in description") with the same sentence as the `with await` variant. The sandbox still serializes an unawaited promise as `{}` without an error ([codemode-sandbox](../codemode-sandbox/NOTES.md#the-missing-await-gap)).

The second mistake, `const tools = …`, was independent of the sentence: 3-7 of 10 runs per cell on 1.0.0, 5/10 and 3/10 on 1.1.0, never with GPT. pi 1.8.0 fixed it in the sandbox: a local declaration now shadows the global ([#11878](https://github.com/earendil-works/pi/pull/11878)).

The A/B script is in git history (`experiments/codemode-await-ab/run.ts` before its removal) for the next prompt change worth measuring.

## Operational note

`pi --mode json` started from a process whose stdin is an open pipe (common in automation) waits for stdin to end before doing anything, because piped stdin is prepended to the prompt. [`lib/pi-cli.ts`](../../lib/pi-cli.ts) spawns pi with stdin closed.

Rerun: `npm run exp -- e2e-mcp-discovery` (about 20 s, a few cents).
