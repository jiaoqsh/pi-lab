// A `run_ci` tool starts a build and parks until the build's webhook arrives as a signal: it returns
// `{ kind: "sleep", signals, until }` instead of a result, and the call holds no process meanwhile. Each phase below is
// its own process on one SQLite file, so "the process died while the call was parked" is a real exit.
//
// Parent mode (no arguments) runs the scenarios as sequences of child processes and emits the comparison.
// Child mode: run.ts <dir> <phase>
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	LiveDoc,
	type SubmissionId,
	type TaskId,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, oneOf, str } from "@earendil-works/pi-schema";
import { emit, log, scratchDir } from "../../lib/experiment.ts";

const HOUR = 60 * 60 * 1000;

type Phase =
	| "park" // submit "Run CI", wait until the call is parked, then exit hard
	| "reopen" // open the database, resume, look, close: what runs when nothing was delivered
	| "deliver" // deliver the webhook (and bad, repeated, late and misaddressed signals), wait for the answer
	| "expire" // open with the clock 3 hours later: the deadline passed while no process ran
	| "early" // the webhook arrives before the tool parks (one process)
	| "stop"; // abort the conversation while the call is parked

const CiResult = defineSignal({
	name: "lab.ci-result",
	version: 1,
	schema: obj({ status: oneOf(["passed", "failed"]), logUrl: str() }),
});

async function child(directory: string, phase: Phase): Promise<void> {
	const context = BACKGROUND_CONTEXT;
	const events = join(directory, "events.log");
	const event = (line: string) => appendFileSync(events, `${phase}: ${line}\n`);
	const ids = join(directory, "ids.json");
	const saved = () => JSON.parse(readFileSync(ids, "utf8")) as { submission: SubmissionId; task: TaskId };

	let harness: Harness;
	const CiParameters = obj({ ref: str() });
	const runCi = defineTool<typeof CiParameters, { buildId: string }, { buildId: string }>({
		name: "run_ci",
		description: "Run CI on a git ref and report the result",
		parameters: CiParameters,
		replay: "safe",
		async execute({ ref }, api, ctx) {
			event(`execute (wake: ${api.wake?.reason ?? "none"})`);
			const state = await api.readSignal(CiResult, "done", ctx);
			if (state?.kind === "value") {
				return {
					output: [{ type: "text", text: `CI ${state.value.status}: ${state.value.logUrl}` }],
					isError: state.value.status !== "passed",
				};
			}
			if (state !== undefined) {
				return { output: [{ type: "text", text: `CI ${api.checkpoint?.buildId} never reported` }], isError: true };
			}
			// The build's idempotency key: memos are first-writer-wins, so a rerun finds the same build.
			const buildId = await api.memo("ci.build", `build-${ref}`, ctx);
			event(`trigger ${buildId}`);
			if (phase === "early") {
				// A fast webhook: delivered after the trigger, before this call has parked.
				event(`early webhook: ${await harness.signal(api.taskId, CiResult, "done", { status: "passed", logUrl: "https://ci/early" }, ctx)}`);
			}
			return { kind: "sleep", checkpoint: { buildId }, signals: [CiResult.key("done")], until: api.now() + 2 * HOUR };
		},
		async cancel(_args, api) {
			event(`cancel ${api.checkpoint?.buildId ?? "(no checkpoint)"}`);
		},
	});

	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const callCi = fauxAssistantMessage([fauxToolCall("run_ci", { ref: "main" }, { id: "ci1" })], { stopReason: "toolUse" });
	const answer = fauxAssistantMessage([fauxText("Done.")]);
	// Only processes that start the call need the tool call; the others only answer once the result is in.
	faux.setResponses(phase === "park" || phase === "early" ? [callCi, answer] : [answer]);

	const registry = createRegistry();
	registry.install(defineExtension({ name: "ci", tools: [runCi] }));
	// The expire phase's clock runs 3 hours ahead of the others: the process was down past the deadline.
	const offset = phase === "expire" ? 3 * HOUR : 0;
	const now = () => Date.now() + offset;
	// `onWake` replaces the Harness's own timer for sleeps; this host only calls resume() at open, as after a restart.
	harness = await Harness.open(
		await openNodeSqliteStorage(join(directory, "session.sqlite")),
		{ models, registry, now, onWake: () => {} },
		context,
	);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();

	const slot = async () => (await harness.snapshot(LiveDoc, root.id, context))?.tools?.[0];
	const parked = async () => {
		for (let i = 0; i < 2000; i++) {
			const found = await slot();
			if (found?.status === "sleeping") return found.taskId as TaskId;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		throw new Error("the call never parked");
	};
	const wake = () => {
		const { active, at } = harness.wake();
		return { active, deadlineInHours: at === undefined ? null : Math.round((at - now()) / HOUR) };
	};
	const answerOf = async (conversation: Conversation, submission: SubmissionId) => {
		const settled = await (await harness.submission(submission, context))!.wait(context);
		const page = await conversation.entries({}, 20, undefined, context);
		const result = page.items.find((entry) => ToolResultEntry.is(entry))?.model?.[0] as ToolResultMessage | undefined;
		return {
			submission: settled.status,
			toolResult: result && {
				isError: result.isError,
				text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
			},
		};
	};

	const out: Record<string, unknown> = {};
	if (phase === "park" || phase === "early") {
		const submission = (await root.submit({ type: "input", content: "Run CI on main" }, context)).id;
		if (phase === "early") {
			Object.assign(out, await answerOf(root, submission));
		} else {
			const task = await parked();
			writeFileSync(ids, JSON.stringify({ submission, task }));
			out.slot = (await slot())?.status;
			out.wake = wake();
			// Nothing to shut down cleanly: the call is parked. Die as a crash would.
			process.stdout.write(JSON.stringify(out));
			process.exit(1);
		}
	} else if (phase === "reopen") {
		await new Promise((resolve) => setTimeout(resolve, 200)); // give resume() time to run anything it would
		out.slot = (await slot())?.status;
		out.wake = wake();
	} else if (phase === "deliver") {
		const { submission, task } = saved();
		const send = (value: unknown, taskId: TaskId = task) =>
			harness.signal(taskId, CiResult, "done", value as { status: "passed"; logUrl: string }, context);
		out.signals = {
			"bad payload": await send({ status: "green" }),
			webhook: await send({ status: "passed", logUrl: "https://ci/1" }),
			"webhook retried": await send({ status: "passed", logUrl: "https://ci/1" }),
		};
		Object.assign(out, await answerOf(root, submission));
		Object.assign(out.signals as object, {
			"after the call ended": await send({ status: "failed", logUrl: "https://ci/late" }),
			"to an unknown task": await send({ status: "passed", logUrl: "https://ci/1" }, 999_999 as TaskId),
		});
		out.wake = wake();
	} else if (phase === "expire") {
		const { submission, task } = saved();
		Object.assign(out, await answerOf(root, submission));
		out.lateWebhook = await harness.signal(task, CiResult, "done", { status: "passed", logUrl: "https://ci/1" }, context);
	} else if (phase === "stop") {
		const { submission } = saved();
		await root.abort(context);
		Object.assign(out, await answerOf(root, submission));
	}
	await harness.close(context);
	process.stdout.write(JSON.stringify(out));
}

function scenario(name: string, phases: Phase[]) {
	log(name);
	const directory = scratchDir("durable-signals");
	const processes = phases.map((phase) => {
		const run = spawnSync(process.execPath, [import.meta.filename, directory, phase], { encoding: "utf8" });
		if (run.status !== 0 && phase !== "park") throw new Error(`${phase} failed (${run.status}):\n${run.stderr}`);
		return { phase, exitCode: run.status, result: run.stdout ? JSON.parse(run.stdout) : null };
	});
	const events = join(directory, "events.log");
	return { processes, events: existsSync(events) ? readFileSync(events, "utf8").trim().split("\n") : [] };
}

if (process.argv.length > 2) {
	const [directory, phase] = process.argv.slice(2);
	await child(directory!, phase as Phase);
	process.exit(0);
} else {
	await emit({
		"1. parked across a process exit, webhook delivered later": scenario("parked", ["park", "reopen", "deliver"]),
		"2. the deadline passes while no process runs": scenario("expired", ["park", "expire"]),
		"3. the webhook arrives before the call parks": scenario("early", ["early"]),
		"4. stopped while parked": scenario("stopped", ["park", "stop"]),
	});
}
