# Mid-conversation system messages on DeepSeek: cache and adherence

**Question.** [midconvo-requests](../midconvo-requests/NOTES.md) shows the request shapes pi sends when the prompt or tools change mid-conversation. On a real provider, does sending a change in place keep the prompt cache, what does collapsing it into the leading system message cost, and does the model follow an instruction that arrives this way?

**What the experiment does.** Two parts, on `deepseek-flash` and `deepseek-v4-pro` through DeepSeek's API:

- **Cache.** For each strategy, a random nonce leads the system prompt so strategies never share cache. A warm-up request (about 2.1k system + 2.1k user tokens) writes the cache; after 3 seconds a follow-up with the change reports `prompt_cache_hit_tokens` (pi-ai maps it to `usage.cacheRead`). "Catalog default" sends the change with the model as pi's catalog declares it; the other rows force `supportsMidConvoSystemMessages` on or off.
- **Adherence.** After one English exchange, a system message says: "From now on, answer only in Chinese, and end every answer with the word DONE." Six follow-up questions per model, with the message sent in place and collapsed. A trial passes if the answer contains Chinese and ends with `DONE`.

Merged from `cache-deepseek` and `midconvo-adherence` on pi 1.8.0. Cost: under $0.02 a run.

## Cache (pi 1.8.0, 2026-12-06, two runs, identical)

| Strategy | flash: hit % | v4-pro: hit % |
|---|---|---|
| no change (baseline) | 96 | 99 |
| prompt change, catalog default | 96 (in place) | **0** (collapsed) |
| prompt change **in place** | 96 | **0** |
| prompt change **collapsed** into the leading system message | 42 | **0** |
| tool added (tool list resent) | 48 | **0** |

- **flash keeps its cache in place.** The change comes after the cached prefix. Collapsing appends it to the system text, so everything after (the 2k-token conversation) is re-billed: 42%. Adding a tool breaks the cache after the system prompt, since DeepSeek renders tool definitions between the system prompt and the messages: 48%.
- **v4-pro loses the whole cache on any change**, in place or collapsed. This matches what DeepSeek's `/models` reports and pi 1.8.0 now follows (`f9570df6c`): `system_prompt_update` is `in-history` for flash and `leading-only` for v4-pro, which "moves it into the leading prompt". Not explained: why collapsing also hits nothing on v4-pro, when on flash the unchanged system text before the appended change still hits (1,792 tokens).
- Hits come in multiples of 256 tokens on flash (1,792 = 7 × 256) and 128 on v4-pro (4,224 = 33 × 128). Observed, not documented.

### History

On pi 1.0.4 (2026-10-03, flash only) the flash rows were the same: in place 96, collapsed 42, tool added 48. pi's catalog then set `supportsMidConvoSystemMessages` only for v4-pro, so by default pi collapsed for flash (the 42% row) and sent v4-pro's changes in place (0% by the table above). pi 1.8.0 swapped both ([midconvo-requests](../midconvo-requests/NOTES.md#history), [#12658](https://github.com/earendil-works/pi/issues/12658)); with the 1.8.0 catalog both models get the best their API allows.

## Adherence

| Model | In place | Collapsed |
|---|---|---|
| deepseek-flash | 6/6, 6/6 (1.8.0); 3/3, 3/3 (1.0.x) | 6/6, 6/6; 3/3, 3/3 |
| deepseek-v4-pro | 5/6, 3/6 (1.8.0); 2/3, 2/3 (1.0.x) | 3/6, 3/6; 2/3, 1/3 |

flash follows the instruction every time, either way. v4-pro misses about a third to half of the time, by answering in English (`The capital of Germany is Berlin.`); in place 8/12 and collapsed 6/12 on 1.8.0 is too small a sample to call a difference.

## Watch on reruns

- A v4-pro row above 0 for an in-place change means DeepSeek started keeping later system messages in history for it; pi's catalog would then be behind.
- `catalogInPlace` in `last-run.json` records the catalog flag each run used.

Rerun: `npm run exp -- midconvo-deepseek` (about a minute); results land in `last-run.json`.
