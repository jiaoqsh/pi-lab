# An MCP server on another machine

**Question.** pi 1.5.1 gave pi-env's daemon a `process` operation (a program with plain stdin and stdout pipes) and pi-mcp a `PipeTransport` that speaks MCP's stdio protocol over such a program. Together they run a stdio MCP server on the machine where the tools run, not where the agent runs. Does a session work end to end, and who stops the server when the client closes, the daemon dies, the connection drops, or a wrapper such as `npx` exits?

**What the experiment does.** pi-mcp's `McpClient` connects through `PipeTransport`, whose `open` calls pi-env's `openProcess(connection, { argv, env, onStdout, onStderr })`. The connection starts the daemon pi-env ships for this machine over a local pipe, as SSH would on a remote one (`lib/pi-env.ts`). The server is [`fixtures/shop-mcp-server.ts`](../../fixtures/shop-mcp-server.ts); with `SHOP_MCP_IGNORE_EOF` it keeps running after its stdin closes, as a server with work in flight would. Without that, it exits on EOF, which would hide who cleans up.

```
McpClient ─ PipeTransport ─ openProcess ─ Connection ─ pipe (ssh) ─▶ pi-env daemon ─ stdin/stdout ─▶ MCP server
```

## Findings (pi 1.8.0)

| Scenario | Client sees | Server process |
|---|---|---|
| 1. a session | `initialize`, `tools/list`, two `tools/call`; `list_orders` returns 3,000 orders (191 KB) in one message | ran with the environment given to `openProcess` (it logged its calls to the file named there) |
| 2. `client.close()`, server exits on EOF | `exited` resolves `0`, under 1 s | ended |
| 3. `client.close()`, server ignores EOF | `exited` rejects `aborted`, after 1 to 3 s | killed by the daemon after `closeTimeoutMs` (2,000 ms) |
| 4. **daemon killed** (SIGKILL) | `exited` rejects `pi-env connection lost`; the client closes; the next call fails `MCP client is closed` | **keeps running**, an orphan nobody can reach |
| 5. transport cut (the proxy standing in for ssh killed) | same as 4 | ended: the daemon sees its stdin close, kills what it started, and exits |
| 6. a wrapper starts the server in the background and exits | `exited` resolves `0` | ended: the daemon kills the wrapper's process group. Control: the same wrapper started without the daemon leaves the server running |

## How it works

- **The transport is MCP's stdio framing over someone else's pipes.** `PipeTransport` writes newline-delimited JSON-RPC through `McpPipe.write`, reads what `onStdout` delivers, and closes when `exited` settles. pi-env's `RemoteProcess` is such a pipe: `write`, `closeStdin`, `close` (kill the process group), `exited`. So any MCP server that runs over stdio can run on the remote side unchanged, here a 191 KB message in one piece.
- **Closing is EOF first, then a kill.** `client.close()` closes stdin and gives the server `closeTimeoutMs` to exit (scenario 2). Only then does it call `close()`, which the daemon turns into a kill of the process group, and `exited` rejects `aborted` (scenario 3).
- **The daemon owns what it started.** When the program exits, the daemon kills the rest of its process group (scenario 6, the `npx` case from pi-env's changelog). When its connection is lost, it kills everything it started (scenario 5).
- **Nothing owns it when the daemon dies.** A SIGKILLed daemon cannot clean up. A server that exits on EOF should still end, since its stdin closes with the daemon (not tested here). One that ignores EOF keeps running (scenario 4), and the client gets the same `pi-env connection lost` as for a dropped connection, after which the server is gone. This is the edge [durable-remote-crash](../durable-remote-crash/NOTES.md) found for commands: the same message for two outcomes, and only the rarer one (a daemon crash) leaves work running.
- **No reconnect.** After a lost connection the client stays closed; the host opens a new transport and client, and a new daemon starts on the next request. MCP sessions keep no state across that, so tool calls in flight are lost.

Source (v1.8.0): pi-env [`src/process.ts`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/env/src/process.ts) (`openProcess`, `RemoteProcess`), pi-mcp [`src/transports/pipe.ts`](https://github.com/earendil-works/pi/blob/v1.8.0/packages/mcp/src/transports/pipe.ts) (`PipeTransport`, `closeTimeoutMs`). Added in 1.5.1: the pi-env changelog ("the daemon's `process` operation runs a program with plain pipes for stdin, stdout and stderr, for programs that speak a protocol on stdin and stdout such as MCP servers") and the pi-mcp changelog (`PipeTransport`).

## Watch on upgrades

- Scenario 4 changing to `serverSurvivedTheDaemon: false` means the daemon found a way to take its programs with it (for example a separate process group per daemon, or a parent-death signal).
- A different `exited` message for 4 than for 5 would let a client tell a daemon crash from a dropped connection.
- `closeTook` and the `aborted` rejection in 3 move if `closeTimeoutMs` changes.

The experiment uses `/bin/sh` and process groups, so it runs on Linux and macOS, not Windows.
