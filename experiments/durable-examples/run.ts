// Run the copied official pi-durable examples against the published packages and record their printed output.
// The examples use the faux provider when OPENAI_API_KEY is unset, which keeps their output deterministic.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { emit, log, scratchDir } from "../../lib/experiment.ts";

const EXAMPLES = ["20-inbox", "23-subagent-background", "25-compaction"];
const { OPENAI_API_KEY: _openaiKey, ...env } = process.env;

const outputs: Record<string, string[]> = {};
for (const name of EXAMPLES) {
	log(name);
	const result = spawnSync(process.execPath, [join(import.meta.dirname, "examples", `${name}.ts`)], {
		encoding: "utf8",
		env,
		cwd: scratchDir(name),
	});
	if (result.status !== 0) throw new Error(`${name} failed:\n${result.stderr}`);
	// Temporary paths differ per run; keep only their role.
	outputs[name] = result.stdout
		.trimEnd()
		.split("\n")
		.map((line) => line.replace(/\/[^\s"']*pi-durable[^\s"']*/g, "<tmp>"));
}

// The usage the faux provider reports decides when 25-compaction compacts. Two requests, the second extending the
// first, without and with a sessionId (which turns on simulated prompt caching): the prompt it reports
// (input + cacheRead + cacheWrite) should equal its own estimate of the prompt in both cases.
async function fauxUsage() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const model = models.getModel("faux", "faux-1")!;
	const results: Record<string, unknown> = {};
	for (const sessionId of [undefined, "session-1"]) {
		faux.setResponses([fauxAssistantMessage([fauxText("ok")]), fauxAssistantMessage([fauxText("ok")])]);
		const messages: Message[] = [{ role: "user", content: "x".repeat(4000), timestamp: 0 }];
		const first = await models.complete(model, { messages }, { sessionId });
		messages.push(first, { role: "user", content: "y".repeat(400), timestamp: 1 });
		const second = await models.complete(model, { messages }, { sessionId });
		const row = ({ usage: { input, cacheRead, cacheWrite } }: typeof first) => ({
			input,
			cacheRead,
			cacheWrite,
			promptCounted: input + cacheRead + cacheWrite,
		});
		results[sessionId ? "with sessionId" : "without sessionId"] = { first: row(first), second: row(second) };
	}
	return results;
}

await emit({ ...outputs, "faux-usage": await fauxUsage() });
