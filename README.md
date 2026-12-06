# pi-lab

Reproducible experiments that show how [pi](https://github.com/earendil-works/pi) works inside, and that track what changes from one release to the next.

Started with pi 1.0 (October 2026): codemode and MCP, deferred tool loading, mid-conversation system messages, virtual models, non-LLM models (Jev), and the experimental pi-durable harness. Each experiment pairs runnable code with notes that explain the mechanism and link to pi's source.

## Experiments

| Experiment | Feature | Needs | What it shows |
|---|---|---|---|
| [codemode-sandbox](experiments/codemode-sandbox/NOTES.md) | codemode | – | QuickJS-in-a-worker sandbox: call bridging, `store()`, error hints, timeout and memory limits, the missing-`await` gap |
| [midconvo-requests](experiments/midconvo-requests/NOTES.md) | system messages | – | One mid-conversation prompt/tool change as Anthropic, OpenAI, Kimi, DeepSeek, and Gemini request bodies |
| [durable-crash](experiments/durable-crash/NOTES.md) | pi-durable | – | Kill the process mid tool call: `replay: "safe"` vs default, memos, when partial output survives |
| [durable-codemode-replay](experiments/durable-codemode-replay/NOTES.md) | pi-durable codemode | – | Kill the process inside a script's tool call: the script replays from its journal with the same clock and randomness, finished calls are not repeated, the interrupted call follows its own replay policy |
| [durable-examples](experiments/durable-examples/NOTES.md) | pi-durable | – | Official examples as a baseline: busy inbox (steer/follow-up), background subagents on SQLite, compaction; the faux provider usage that drives compaction (double-counted from 1.0.2 to 1.4.0, [#11301](https://github.com/earendil-works/pi/issues/11301)) |
| [durable-signals](experiments/durable-signals/NOTES.md) | pi-durable | – | A tool parks until a webhook signal arrives: a restart runs nothing for it, a late process finds its deadline expired, an early signal wakes it at once, and a stop runs its `cancel` |
| [durable-conformance](experiments/durable-conformance/NOTES.md) | pi-durable, pi-env | – | pi-durable's own conformance suites on the local and remote (pi-env daemon) environments and on the memory, JSONL, and SQLite storages |
| [durable-remote-crash](experiments/durable-remote-crash/NOTES.md) | pi-durable, pi-env | – | Tools on a pi-env daemon: the daemon, the transport, or the harness dies mid-command |
| [remote-mcp](experiments/remote-mcp/NOTES.md) | pi-mcp, pi-env | – | An MCP server run by a pi-env daemon through `PipeTransport`: a session, closing, a daemon crash (the server is orphaned), a dropped connection and an exiting wrapper (the daemon cleans up) |
| [chord-server-worker](experiments/chord-server-worker/NOTES.md) | chord v2 (experimental) | – | A server forks one worker per project on demand and relays to it; the owner is granted a tick that gives `add`, the guest is not; a killed worker is forked again and its notes come back from its store |
| [chord-durable-session](experiments/chord-durable-session/NOTES.md) | chord v2 (experimental) + pi-durable | – | A Durable Harness inside a Chord worker, on the worker's store; a worker killed mid tool call is forked again, the tool resumes from its memos, and both clients' references follow |
| [midconvo-deepseek](experiments/midconvo-deepseek/NOTES.md) | system messages | DeepSeek | Measured cache hits per strategy (flash in place 96%, collapsed 42%; v4-pro 0% after any change) and whether the models follow a mid-conversation instruction |
| [jev-classify](experiments/jev-classify/NOTES.md) | non-LLM models | TypeSafe | Typed classifier answers with probabilities, about 250 ms per call |
| [e2e-mcp-discovery](experiments/e2e-mcp-discovery/NOTES.md) | codemode, tool_search | DeepSeek | Real pi + a local MCP server: how models find hidden MCP tools, and what it costs |
| [e2e-virtual-router](experiments/e2e-virtual-router/NOTES.md) | virtual models | DeepSeek, TypeSafe | A router that plans on v4-pro (picked by Jev) and implements on flash |

## Release analyst

[`analyst/`](analyst/README.md) is an application built on pi-durable: for a tracking report, it sends one subagent per changed experiment to explain the change from pi's changelogs, commits, and source, and drafts NOTES.md updates and a PR summary. On the 1.0.0 -> 1.0.2 upgrade, with notes from before that upgrade, it found both known causes, quoting lines that check out in the source; a run killed midway resumes without repeating finished subagents.

## Run

Node 22.18 or newer (TypeScript runs natively).

```bash
npm ci --ignore-scripts
npm run exp -- list              # experiments and the keys they need
npm run exp -- --offline         # all key-free experiments, compared with their snapshots
npm run exp -- codemode-sandbox  # one experiment
cp .env.example .env             # add keys for the others
npm run exp -- --all
```

`PI_LAB_VERBOSE=1` streams each experiment's log. Experiments call real APIs only when their keys are set; a full keyed run costs a few cents.

## Local UI

```bash
npm run ui
```

Open the printed `http://127.0.0.1:4173/#token=…` URL. The UI lists the experiments by feature, renders their notes, shows their source (`run.ts` plus the fixtures and helpers listed under `related` in `meta.json`, highlighted), runs them with a live log, shows the diff when a key-free result no longer matches its snapshot (with a button to accept it), and lets you enter API keys.

![pi-lab UI showing a snapshot diff](docs/ui.png)

It is built for your own machine only:

- It listens on `127.0.0.1` and rejects requests whose `Host` header is not that address (DNS rebinding).
- Every API call needs the random token printed at startup, so other web pages you have open cannot start runs or spend credits. The token travels in the URL fragment, which browsers never send to servers.
- Keys entered in the UI stay in server memory unless you choose to save them to `.env`; values are never sent back to the page. Only keys that an experiment declares can be set.

## How tracking works

pi packages are pinned to exact versions in `package.json`.

- **Key-free experiments are deterministic.** Their result is stored in `snapshot.json`; the runner fails when a result differs and prints a diff. `--update` accepts the new result.
- **Every day**, [`track.yml`](.github/workflows/track.yml) checks npm for a newer `@earendil-works/pi-ai`. If there is one, it upgrades all pi packages, reruns the key-free experiments with `--update`, and opens a pull request whose body is the report: which experiments changed, with diffs, and which failed. A failing experiment is a signal too: pi-durable and parts of codemode are experimental and change without notice.
- **Experiments that call models** vary between runs. They write `last-run.json` (with the pi versions used) and are rerun by hand.

The first tracking PR (pi 1.0.0 -> 1.0.2) caught two changes: Anthropic mid-conversation tools are now defined inline ([midconvo-requests](experiments/midconvo-requests/NOTES.md#history)), and the pi-durable compaction example stopped recovering from a context overflow, traced to the faux provider double-counting cache writes once 1.0.2 started passing a session ID ([durable-examples](experiments/durable-examples/NOTES.md#changed-in-102-the-overflow-retry-no-longer-happens-in-this-example)).

## Layout

```
experiments/<name>/
  meta.json        title, feature, required keys, related files shown in the UI
  run.ts           prints one JSON result to stdout, logs to stderr
  NOTES.md         question, findings, mechanism, source links
  snapshot.json    key-free experiments: the expected result
  last-run.json    keyed experiments: the latest recorded result
fixtures/          shop MCP server, virtual-model router extension
lib/               experiment helpers, running the pi CLI in an isolated config dir
runner/            the experiment runner (core.ts, shared with the UI) and its diff
analyst/           the release analyst (pi-durable application)
ui/                local web UI: server.ts (node:http) and index.html (no build step)
```

Keys stay in `.env` (git-ignored). Nothing here is meant to be hosted: experiments spawn processes, run MCP servers, and kill themselves on purpose.

## License

MIT. `experiments/durable-examples/examples/` are copied from pi v1.0.0 (MIT, Copyright (c) Earendil Works) with imports changed to the published packages; 23-subagent-background follows upstream's migrations since.
