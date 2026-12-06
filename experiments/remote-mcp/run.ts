// An MCP server on another machine: pi-mcp's McpClient speaks MCP's stdio protocol through PipeTransport, over a
// program that pi-env's daemon runs with plain pipes (`openProcess`, the daemon's `process` operation). The "other
// machine" is the daemon pi-env ships for this one, started over a local pipe as SSH would start it.
//
//   McpClient ─ PipeTransport ─ openProcess ─ Connection ─ pipe (ssh) ─▶ pi-env daemon ─ stdin/stdout ─▶ shop MCP server
//
// Scenarios: a session, closing it with a server that exits on EOF and one that does not, the daemon killed, the
// transport cut, and a wrapper that exits while the server it started keeps running.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpClient, PipeTransport } from "@earendil-works/pi-mcp";
import { Connection, openProcess, type RemoteProcess } from "@earendil-works/pi-env";
import { emit, log, ROOT, scratchDir } from "../../lib/experiment.ts";
import { localConnection, localDaemon } from "../../lib/pi-env.ts";

const SERVER = join(ROOT, "fixtures", "shop-mcp-server.ts");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
/** Wait up to `ms` for the process to end; true if it did. */
async function ends(pid: number, ms = 5000) {
	for (const started = Date.now(); Date.now() - started < ms; await sleep(20)) if (!isAlive(pid)) return true;
	return false;
}
/** An error as data, without pids or paths that differ per run. */
const describe = (error: unknown) =>
	error instanceof Error
		? `${error.constructor.name}: ${error.message.replace(/\d{3,}/g, "<n>").replace(/\/[^\s"']+/g, "<path>")}`
		: String(error);
const settle = (promise: Promise<unknown>) =>
	promise.then(
		(value) => `resolved ${JSON.stringify(value)}`,
		(error) => `rejected ${describe(error)}`,
	);

/** The shop server on the daemon behind `connection`, an MCP client on top, and what the pieces report. */
async function openShop(connection: Connection, options: { ignoreEof?: boolean; log?: string } = {}) {
	let remote: RemoteProcess | undefined;
	const transport = new PipeTransport({
		open: async ({ onStdout, onStderr }) => {
			remote = await openProcess(connection, {
				cwd: ROOT,
				argv: [process.execPath, SERVER],
				// Added to the daemon's environment: the server reads its settings there, on the remote side.
				env: {
					...(options.ignoreEof ? { SHOP_MCP_IGNORE_EOF: "1" } : {}),
					...(options.log ? { SHOP_MCP_LOG: options.log } : {}),
				},
				onStdout,
				onStderr,
			});
			return remote;
		},
	});
	const client = new McpClient({ name: "pi-lab", version: "1.0.0", requestTimeoutMs: 5000 });
	let closeEvents = 0;
	client.onClose(() => {
		closeEvents++;
	});
	const initialized = await client.connect(transport);
	return { client, initialized, remote: remote!, closeEvents: () => closeEvents };
}

const result: Record<string, unknown> = {};

// 1. A session: the daemon runs the server; the client lists and calls its tools.
{
	log("1. session");
	const connection = localConnection();
	const info = await connection.info();
	const calls = join(scratchDir("remote-mcp"), "calls.log");
	const shop = await openShop(connection, { log: calls });
	const tools = await shop.client.listTools();
	const customer = await shop.client.callTool("get_customer", { id: "C16" });
	const orders = await shop.client.callTool("list_orders", {});
	const ordersText = orders.content[0]?.type === "text" ? orders.content[0].text : "";
	await shop.client.close();
	result["1. a session over pi-env"] = {
		daemonHasProcessOperation: info.features?.includes("process") ?? false,
		server: shop.client.serverInfo,
		instructions: shop.client.instructions,
		tools: tools.map((tool) => tool.name),
		getCustomer: customer.content,
		listOrders: { orders: (JSON.parse(ordersText) as { orders: unknown[] }).orders.length, bytes: ordersText.length },
		// Written by the server, from the environment the daemon gave it.
		serverLog: readFileSync(calls, "utf8").trim().split("\n"),
	};
	connection.close();
}

// 2. Closing the client: stdin closes, and a server that ends on EOF exits by itself; one that does not is killed after
//    PipeTransport's closeTimeoutMs (default 2000 ms).
for (const ignoreEof of [false, true]) {
	const label = ignoreEof ? "3. close, server ignores EOF" : "2. close, server exits on EOF";
	log(label);
	const connection = localConnection();
	const shop = await openShop(connection, { ignoreEof });
	const started = Date.now();
	await shop.client.close();
	const exited = await settle(shop.remote.exited);
	const ms = Date.now() - started;
	result[label] = {
		exited,
		serverEnded: await ends(shop.remote.pid),
		closeTook: ms < 1000 ? "under 1 s" : ms < 3000 ? "1 to 3 s" : "over 3 s",
		closeEvents: shop.closeEvents(),
	};
	connection.close();
}

// 4. The daemon is killed (a crash, an OOM kill): nothing is left to stop the server it started.
{
	log("4. daemon killed");
	const connection = localConnection();
	const shop = await openShop(connection, { ignoreEof: true });
	const daemonPid = (await connection.info()).pid;
	process.kill(daemonPid, "SIGKILL");
	const exited = await settle(shop.remote.exited);
	await sleep(200);
	const nextCall = await settle(shop.client.callTool("get_customer", { id: "C16" }));
	await sleep(1000);
	const serverSurvived = isAlive(shop.remote.pid);
	if (serverSurvived) process.kill(shop.remote.pid, "SIGKILL");
	result["4. daemon killed"] = {
		exited,
		clientState: shop.client.connectionState,
		closeEvents: shop.closeEvents(),
		nextCall,
		serverSurvivedTheDaemon: serverSurvived,
	};
	connection.close();
}

// 5. The transport is cut while the daemon lives (a dropped SSH connection): the daemon sees its stdin close, kills
//    what it started, and exits.
{
	log("5. transport cut");
	const pidFile = join(scratchDir("remote-mcp-proxy"), "proxy.pid");
	process.env.PIPE_PROXY_PID_FILE = pidFile;
	const connection = new Connection({ command: [process.execPath, join(ROOT, "fixtures", "pipe-proxy.ts"), localDaemon()] });
	const shop = await openShop(connection, { ignoreEof: true });
	const daemonPid = (await connection.info()).pid;
	process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
	const exited = await settle(shop.remote.exited);
	const serverEnded = await ends(shop.remote.pid);
	const daemonEnded = await ends(daemonPid);
	if (!serverEnded) process.kill(shop.remote.pid, "SIGKILL");
	result["5. transport cut"] = { exited, clientState: shop.client.connectionState, serverEnded, daemonEnded };
	delete process.env.PIPE_PROXY_PID_FILE;
	connection.close();
}

// 6. A wrapper that starts the server and exits, as `npx` can: the daemon kills the wrapper's process group when the
//    wrapper exits, so the server it left behind does not keep running.
{
	log("6. wrapper exits");
	const connection = localConnection();
	const pidFile = join(scratchDir("remote-mcp-wrapper"), "server.pid");
	const script = `SHOP_MCP_IGNORE_EOF=1 "${process.execPath}" "${SERVER}" < /dev/null > /dev/null 2>&1 & echo $! > "${pidFile}"; exit 0`;
	// Control: the same wrapper started without the daemon. Its server keeps running after the wrapper exits.
	spawnSync("/bin/sh", ["-c", script]);
	const plainPid = Number(readFileSync(pidFile, "utf8"));
	await sleep(1000);
	const plainServerRunning = isAlive(plainPid);
	if (plainServerRunning) process.kill(plainPid, "SIGKILL");
	const wrapper = await openProcess(connection, { cwd: ROOT, argv: ["/bin/sh", "-c", script], onStdout: () => {} });
	const exited = await settle(wrapper.exited);
	const serverPid = Number(readFileSync(pidFile, "utf8"));
	const serverEnded = await ends(serverPid);
	if (!serverEnded) process.kill(serverPid, "SIGKILL");
	result["6. wrapper exits, its server keeps running"] = {
		withoutDaemon: { serverStillRunningAfter1s: plainServerRunning },
		throughDaemon: { wrapperExited: exited, serverEnded },
	};
	connection.close();
}

await emit(result);
