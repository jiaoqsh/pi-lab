// Mid-conversation system messages on DeepSeek's API, measured two ways.
//
// 1. Cache: per model and strategy, a fresh nonce leads the system prompt (no cache sharing between strategies), a
//    warm-up request writes the cache, and the follow-up after a mid-conversation change reports how many prompt
//    tokens hit the cache. "catalog default" sends the change with the model as pi's catalog declares it.
// 2. Adherence: after one English exchange, a system message asks for Chinese plus a trailing "DONE"; each model runs
//    with that message sent in place and collapsed into the leading system prompt.
import type { Api, AssistantMessage, Context, Message, Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { emit, log, requireEnv, truncate } from "../../lib/experiment.ts";

requireEnv("DEEPSEEK_API_KEY");

const MODEL_IDS = ["deepseek-flash", "deepseek-v4-pro"];
const models = createModels();
models.setProvider(deepseekProvider());
const catalog = (id: string) => models.getModel("deepseek", id)!;
const withMidConvo = (base: Model<Api>, inPlace: boolean) =>
	({ ...base, compat: { ...base.compat, supportsMidConvoSystemMessages: inPlace } }) as Model<Api>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (message: AssistantMessage) =>
	message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();

// --- 1. cache ------------------------------------------------------------------------------------------------------

// Plain JSON Schema, so the request bodies stay comparable across releases.
const read = { name: "read", description: "Read a file", parameters: { type: "object", required: ["path"], properties: { path: { type: "string" } } } };
const deploy = { name: "deploy", description: "Deploy a service", parameters: { type: "object", required: ["service"], properties: { service: { type: "string" } } } };

// About 2k tokens each, so "system only" and "system + conversation" hits are easy to tell apart.
const filler = (topic: string, n: number) =>
	Array.from({ length: n }, (_, i) => `${topic} rule ${i}: keep answers short, cite file paths, prefer small diffs.`).join("\n");
const SYSTEM = filler("Style", 110);
const USER_1 = `Here is some context you can ignore:\n${filler("Context", 110)}\nReply with just OK.`;

async function ask(model: Model<Api>, messages: Message[]) {
	const response = await models.complete(model, { messages } satisfies Context, { maxTokens: 20 });
	if (response.stopReason === "error") throw new Error(response.errorMessage);
	return response;
}

async function cacheRow(model: Model<Api>, change: "none" | "text" | "tool") {
	const nonce = Math.random().toString(36).slice(2);
	const messages: Message[] = [
		{ role: "system", content: `Session ${nonce}.\n${SYSTEM}`, toolsAdded: [read], timestamp: 0 },
		{ role: "user", content: USER_1, timestamp: 1 },
	];
	messages.push(await ask(model, messages));
	if (change !== "none") {
		messages.push({
			role: "system",
			content: "Deployments are now allowed.",
			...(change === "tool" ? { toolsAdded: [deploy] } : {}),
			timestamp: 2,
		});
	}
	messages.push({ role: "user", content: "Reply with just OK again.", timestamp: 3 });
	await sleep(3000); // DeepSeek builds its cache asynchronously
	const follow = await ask(model, messages);
	const prompt = follow.usage.input + follow.usage.cacheRead;
	return {
		followUpPromptTokens: prompt,
		cacheHitTokens: follow.usage.cacheRead,
		hitPercent: Math.round((100 * follow.usage.cacheRead) / prompt),
	};
}

const cache: Record<string, unknown> = {};
for (const id of MODEL_IDS) {
	const base = catalog(id);
	const strategies: [string, Model<Api>, "none" | "text" | "tool"][] = [
		["baseline: no change", base, "none"],
		["prompt change, catalog default", base, "text"],
		["prompt change in place (mid-conversation system message)", withMidConvo(base, true), "text"],
		["prompt change collapsed into the leading system message", withMidConvo(base, false), "text"],
		["tool added in place (no native tool additions: tool list resent)", withMidConvo(base, true), "tool"],
	];
	const rows: Record<string, unknown> = {};
	for (const [label, model, change] of strategies) {
		log(`cache ${id}: ${label}`);
		rows[label] = await cacheRow(model, change);
	}
	const compat = base.compat ?? {};
	const catalogInPlace = "supportsMidConvoSystemMessages" in compat && compat.supportsMidConvoSystemMessages === true;
	cache[id] = { catalogInPlace, strategies: rows };
}

// --- 2. adherence --------------------------------------------------------------------------------------------------

const QUESTIONS = [
	"What is the capital of Germany?",
	"Name one planet with rings.",
	"What is 12 times 12?",
	"What color is the sky on a clear day?",
	"How many legs does a spider have?",
	"What is the boiling point of water in Celsius?",
];
const INSTRUCTION = "From now on, answer only in Chinese, and end every answer with the word DONE.";

async function trial(model: Model<Api>, question: string) {
	const messages: Message[] = [
		{ role: "system", content: "You are a helpful assistant. Answer in one short sentence.", timestamp: 0 },
		{ role: "user", content: "What is the capital of France?", timestamp: 1 },
	];
	messages.push(await models.complete(model, { messages }, { maxTokens: 300 }));
	messages.push({ role: "system", content: INSTRUCTION, timestamp: 2 });
	messages.push({ role: "user", content: question, timestamp: 3 });
	const answer = await models.complete(model, { messages }, { maxTokens: 300 });
	if (answer.stopReason === "error") return { pass: false, answer: `ERROR ${answer.errorMessage}` };
	const text = textOf(answer);
	return { pass: /[一-鿿]/.test(text) && /DONE\W*$/.test(text), answer: truncate(text, 80) };
}

const adherence: Record<string, unknown> = {};
for (const id of MODEL_IDS) {
	for (const inPlace of [true, false]) {
		const label = `${id} ${inPlace ? "in place" : "collapsed"}`;
		log(`adherence ${label}`);
		const trials = await Promise.all(QUESTIONS.map((question) => trial(withMidConvo(catalog(id), inPlace), question)));
		adherence[label] = { passed: `${trials.filter((t) => t.pass).length}/${trials.length}`, trials };
	}
}

await emit({ cache, adherence: { instruction: INSTRUCTION, results: adherence } });
