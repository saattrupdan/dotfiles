import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import thinkingStatus from "../thinking-status/index.ts";
import rateLimitRetry, { isTransientWebSocketClosure, RETRY_STATE_EVENT, summarizeHtmlError } from "./index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

function harness(wait: (delay: number, signal: AbortSignal | undefined) => Promise<boolean> = async () => true) {
	const handlers = new Map<string, Handler>();
	const workingLabels: Array<string | undefined> = [];
	const retryStates: boolean[] = [];
	const delays: number[] = [];
	const messages: Array<{ customType: string; content: string; display: boolean }> = [];
	let command: ((args: string, ctx: unknown) => void) | undefined;
	const ctx = {
		signal: new AbortController().signal,
		ui: {},
	};
	const pi = {
		events: {
			emit: (name: string, data: { label?: string; retrying?: boolean }) => {
				if (name === RETRY_STATE_EVENT) retryStates.push(data.retrying ?? false);
				else {
					assert.equal(name, "thinking-status:override");
					workingLabels.push(data.label);
				}
			},
		},
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
		sendMessage: (message: { customType: string; content: string; display: boolean }) => {
			messages.push(message);
		},
		registerCommand: (_name: string, options: { handler: (args: string, ctx: unknown) => void }) => {
			command = options.handler;
		},
	} as unknown as ExtensionAPI;
	rateLimitRetry(pi, async (delay, signal) => {
		delays.push(delay);
		return wait(delay, signal);
	});
	return {
		workingLabels,
		retryStates,
		delays,
		messages,
		emit: async (name: string, event: unknown = {}) => {
			const handler = handlers.get(name);
			assert.ok(handler, `Missing ${name} handler`);
			return await handler(event, ctx);
		},
		command: (args: string) => {
			assert.ok(command);
			command(args, ctx);
		},
	};
}

const rateLimited = () => ({
	message: { role: "assistant", stopReason: "error", errorMessage: '{"detail":"Rate limit exceeded"}', content: [] },
});
const codexError = "Error: Codex error: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists.";
const upstreamBufferError = "exceeded request buffer limit while retrying upstream";
const disconnectedErrors = [
	"Error: upstream connect error or disconnect/reset before headers. retried and the latest reset reason: remote connection failure",
	"Error: terminated: other side closed (UND_ERR_SOCKET)",
	"Error: terminated: other side closed",
	"Error: WebSocket error",
];
const success = () => ({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } });

test("masks rate-limit errors, keeps one run, counts each retry and resets on success", async () => {
	const run = harness();
	await run.emit("session_start");
	for (let n = 1; n <= 6; n++) {
		const start = rateLimited();
		await run.emit("message_start", start);
		assert.equal(start.message.stopReason, "pending", "the initial TUI frame must not flash the error");
		assert.equal(start.message.errorMessage, undefined);
		const masked = await run.emit("message_end", rateLimited()) as { message: { stopReason: string; errorMessage?: string } };
		assert.equal(masked.message.stopReason, "stop");
		assert.equal(masked.message.errorMessage, undefined);
		assert.equal(run.workingLabels.at(-1), n === 1 ? "Retrying..." : `Retrying for the ${n}${["st", "nd", "rd"][n - 1] ?? "th"} time...`);
		await run.emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "start" } });
		assert.equal(run.workingLabels.at(-1), n === 1 ? "Retrying..." : `Retrying for the ${n}${["st", "nd", "rd"][n - 1] ?? "th"} time...`);
		const result = await run.emit("turn_end") as { continue: boolean; entries: Array<{ display: boolean }> };
		assert.equal(result.continue, true);
		assert.equal(result.entries[0].display, false);
	}
	assert.deepEqual(run.delays, [2000, 4000, 8000, 16000, 32000, 60000]);
	assert.equal(run.messages.length, 0, "no standalone retry turns or displayed prompts");
	await run.emit("message_end", success());
	assert.equal(run.workingLabels.at(-1), undefined);
	assert.equal(await run.emit("turn_end"), undefined);
	await run.emit("message_end", rateLimited());
	assert.equal(run.workingLabels.at(-1), "Retrying...");
});

test("first real streamed output ends the retry state before message_end", async () => {
	for (const type of ["text_delta", "thinking_delta", "toolcall_delta"]) {
		const run = harness();
		await run.emit("message_end", rateLimited());
		assert.equal(run.workingLabels.at(-1), "Retrying...");
		await run.emit("turn_end");
		await run.emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type } });
		assert.equal(run.workingLabels.at(-1), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
		await run.emit("message_end", rateLimited());
		assert.equal(run.workingLabels.at(-1), "Retrying...", "retries after recovery start at one again");
	}
});

test("empty transient transport errors retry until connectivity returns", async () => {
	const run = harness();
	for (const error of ["fetch failed", "connect ETIMEDOUT 1.2.3.4:443", "getaddrinfo EAI_AGAIN example.com", "socket hang up"]) {
		const failed = { message: { role: "assistant", stopReason: "error", errorMessage: error, content: [] } };
		await run.emit("message_start", failed);
		assert.equal(failed.message.stopReason, "pending");
		const result = await run.emit("message_end", { message: { ...failed.message, stopReason: "error", errorMessage: error } }) as { message: { stopReason: string } };
		assert.equal(result.message.stopReason, "stop");
		assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
	}
	assert.deepEqual(run.delays, [2000, 4000, 8000, 16000]);
	await run.emit("message_end", success());
	assert.equal(await run.emit("turn_end"), undefined);
});

for (const errorMessage of disconnectedErrors) {
	test(`connection failures retry without displaying errors: ${errorMessage}`, async () => {
		const run = harness();
		const failed = () => ({ message: {
			role: "assistant", stopReason: "error", errorMessage, content: [],
		} });
		for (let attempt = 0; attempt < 6; attempt++) {
			const start = failed();
			await run.emit("message_start", start);
			assert.equal(start.message.stopReason, "pending");
			assert.equal(start.message.errorMessage, undefined);
			const masked = await run.emit("message_end", failed()) as { message: {
				stopReason: string; errorMessage?: string; diagnostics: Array<{ error: { message: string } }>;
			} };
			assert.equal(masked.message.stopReason, "stop");
			assert.equal(masked.message.errorMessage, undefined);
			assert.equal(masked.message.diagnostics[0].error.message, errorMessage);
			const turn = await run.emit("turn_end") as { continue: boolean; entries: Array<{ display: boolean }> };
			assert.equal(turn.continue, true);
			assert.equal(turn.entries[0].display, false);
		}
		assert.deepEqual(run.delays, [2000, 4000, 8000, 16000, 32000, 60000]);
		assert.equal(run.messages.length, 0);
		await run.emit("message_end", success());
		assert.equal(run.retryStates.at(-1), false);
		assert.equal(await run.emit("turn_end"), undefined);
		run.command("off");
		const disabled = failed();
		await run.emit("message_start", disabled);
		assert.equal(disabled.message.stopReason, "error");
		assert.equal(await run.emit("message_end", disabled), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
	});
}

test("empty server overload errors retry quietly until recovery", async () => {
	const run = harness();
	for (const error of [
		"Error: Codex error: Our servers are currently overloaded. Please try again later.",
		"Service is overloaded. Please try again later.",
	]) {
		const failed = { message: { role: "assistant", stopReason: "error", errorMessage: error, content: [] } };
		await run.emit("message_start", failed);
		assert.equal(failed.message.stopReason, "pending");
		assert.equal(failed.message.errorMessage, undefined);
		const masked = await run.emit("message_end", { message: { ...failed.message, stopReason: "error", errorMessage: error } }) as { message: { stopReason: string; errorMessage?: string } };
		assert.equal(masked.message.stopReason, "stop");
		assert.equal(masked.message.errorMessage, undefined);
		assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
	}
	assert.deepEqual(run.delays, [2000, 4000]);
	assert.equal(run.workingLabels.at(-1), "Retrying for the 2nd time...");
	await run.emit("message_end", success());
	assert.equal(await run.emit("turn_end"), undefined);
});

test("generic Codex processing failures retry without rendering an error", async () => {
	const run = harness();
	for (let n = 1; n <= 2; n++) {
		const failed = () => ({ message: { role: "assistant", stopReason: "error", errorMessage: codexError, content: [] } });
		const start = failed();
		await run.emit("message_start", start);
		assert.equal(start.message.stopReason, "pending");
		assert.equal(start.message.errorMessage, undefined);
		const masked = await run.emit("message_end", failed()) as { message: {
			stopReason: string; errorMessage?: string; content: unknown[];
		} };
		assert.equal(masked.message.stopReason, "stop");
		assert.equal(masked.message.errorMessage, undefined);
		assert.deepEqual(masked.message.content, []);
		assert.equal(run.workingLabels.at(-1), n === 1 ? "Retrying..." : "Retrying for the 2nd time...");
		assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
	}
	assert.deepEqual(run.delays, [2000, 4000]);
	assert.deepEqual(run.retryStates, [true, true]);
	assert.equal(run.messages.length, 0);
	await run.emit("message_end", success());
	assert.equal(run.retryStates.at(-1), false);
	assert.equal(run.workingLabels.at(-1), undefined);
});

test("opaque Codex Bad Request retries three times, then preserves a persistent failure", async () => {
	for (const errorMessage of ['{"detail":"Bad Request"}', 'Error: {"detail":"Bad Request"}']) {
		const run = harness();
		const failed = () => ({ message: {
			role: "assistant", provider: "openai-codex", stopReason: "error", errorMessage, content: [],
		} });
		for (let attempt = 0; attempt < 3; attempt++) {
			const start = failed();
			await run.emit("message_start", start);
			assert.equal(start.message.stopReason, "pending", "the recoverable error must not stop the loop");
			const masked = await run.emit("message_end", failed()) as { message: { stopReason: string } };
			assert.equal(masked.message.stopReason, "stop");
			assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
		}
		const final = failed();
		await run.emit("message_start", final);
		assert.equal(final.message.stopReason, "error", "persistent failures remain visible");
		assert.equal(await run.emit("message_end", failed()), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
		assert.deepEqual(run.delays, [2000, 4000, 8000]);
		assert.equal(run.retryStates.at(-1), false);
	}
});

test("ambiguous Codex usage-limit errors retry three times while preserving diagnostics", async () => {
	for (const errorMessage of ["You have hit your ChatGPT usage limit.", "Error: You have hit your ChatGPT usage limit."]) {
		const run = harness();
		const failed = () => ({ message: {
			role: "assistant", provider: "openai-codex", stopReason: "error", errorMessage, content: [],
		} });
		for (let attempt = 0; attempt < 3; attempt++) {
			const start = failed();
			await run.emit("message_start", start);
			assert.equal(start.message.stopReason, "pending");
			assert.equal(start.message.errorMessage, undefined);
			const masked = await run.emit("message_end", failed()) as { message: {
				stopReason: string; diagnostics: Array<{ error: { message: string } }>;
			} };
			assert.equal(masked.message.stopReason, "stop");
			assert.equal(masked.message.diagnostics[0].error.message, errorMessage);
			assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
		}
		const final = failed();
		await run.emit("message_start", final);
		assert.equal(final.message.stopReason, "error");
		assert.equal(await run.emit("message_end", final), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
		assert.deepEqual(run.delays, [2000, 4000, 8000]);
		assert.equal(run.retryStates.at(-1), false);
	}
});

test("alternating ambiguous Codex errors cannot restart an exhausted retry budget", async () => {
	const run = harness();
	const failed = (errorMessage = "You have hit your ChatGPT usage limit.") => ({ message: {
		role: "assistant", provider: "openai-codex", stopReason: "error", errorMessage, content: [],
	} });
	for (const error of ["You have hit your ChatGPT usage limit.", '{"detail":"Bad Request"}', "You have hit your ChatGPT usage limit."]) {
		assert.ok(await run.emit("message_end", failed(error)));
		assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
	}
	assert.equal(await run.emit("message_end", failed()), undefined);
	await run.emit("message_end", { message: { role: "user", content: "Continue" } });
	assert.equal(await run.emit("message_end", failed()), undefined);
	assert.equal(await run.emit("turn_end"), undefined);
	await run.emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta" } });
	assert.ok(await run.emit("message_end", failed()));
	assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
});

test("ambiguous-limit recovery leaves detailed quota errors and partial output visible", async () => {
	const run = harness();
	const generic = "You have hit your ChatGPT usage limit.";
	for (const message of [
		{ provider: "openai", errorMessage: generic, content: [] },
		{ errorMessage: generic, content: [] },
		{ provider: "openai-codex", errorMessage: "You have hit your ChatGPT usage limit (pro plan).", content: [] },
		{ provider: "openai-codex", errorMessage: `${generic} Try again in ~120 min.`, content: [] },
		{ provider: "openai-codex", errorMessage: '{"error":{"code":"usage_limit_reached"}}', content: [] },
		...[
			[{ type: "text", text: "partial" }],
			[{ type: "thinking", thinking: "reasoning" }],
			[{ type: "toolCall", name: "bash" }],
		].map((content) => ({ provider: "openai-codex", errorMessage: generic, content })),
	]) {
		const failed = { message: { role: "assistant", stopReason: "error", ...message } };
		await run.emit("message_start", failed);
		assert.equal(failed.message.stopReason, "error");
		assert.equal(failed.message.errorMessage, message.errorMessage);
		assert.equal(await run.emit("message_end", failed), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
	}
	run.command("off");
	const disabled = { message: { role: "assistant", provider: "openai-codex", stopReason: "error", errorMessage: generic, content: [] } };
	await run.emit("message_start", disabled);
	assert.equal(disabled.message.stopReason, "error");
	assert.equal(await run.emit("message_end", disabled), undefined);
	assert.equal(await run.emit("turn_end"), undefined);
	assert.deepEqual(run.delays, []);
});

test("masked failures retain original errors and transport diagnostics in session metadata", async () => {
	for (const errorMessage of ['{"detail":"Bad Request"}', 'Error: {"detail":"Bad Request"}', 'fetch failed']) {
		const run = harness();
		const transport = { type: "provider_transport_failure", timestamp: 1, error: { message: "WebSocket error" } };
		const failed = { message: {
			role: "assistant", provider: "openai-codex", stopReason: "error", errorMessage, content: [],
			diagnostics: [transport],
		} };
		const result = await run.emit("message_end", failed) as { message: {
			stopReason: string; diagnostics: Array<{ type: string; error: { message: string }; details?: { attempt: number } }>;
		} };
		assert.equal(result.message.stopReason, "stop");
		assert.deepEqual(result.message.diagnostics[0], transport);
		assert.equal(result.message.diagnostics[1].type, "model_request_retry");
		assert.equal(result.message.diagnostics[1].error.message, errorMessage);
		assert.equal(result.message.diagnostics[1].details?.attempt, 1);
		assert.equal(failed.message.stopReason, "error", "the input message remains unchanged");
		assert.equal(failed.message.diagnostics.length, 1);
	}
});

test("retries keep the original request context without hiding real conversation", async () => {
	const run = harness();
	const user = { role: "user", content: "Finish the task" };
	const toolCall = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] };
	const toolResult = { role: "toolResult", content: [{ type: "text", text: "Done" }] };
	const unrelated = { role: "custom", customType: "other:context", content: "Keep this" };
	const empty = { role: "assistant", stopReason: "stop", content: [] };
	const original = [user, toolCall, toolResult, unrelated, empty];
	const messages = [...original];
	for (let attempt = 0; attempt < 8; attempt++) {
		const masked = await run.emit("message_end", { message: {
			role: "assistant", provider: "openai-codex", stopReason: "error",
			errorMessage: "fetch failed", content: [],
		} }) as { message: unknown };
		messages.push(masked.message as typeof empty);
		// Filter before turn_end too: a failure must not require its following marker.
		assert.deepEqual((await run.emit("context", { messages }) as { messages: unknown[] }).messages, original);
		const turn = await run.emit("turn_end") as { entries: Array<{ customType: string; content: string }> };
		messages.push({ role: "custom", ...turn.entries[0] });
		assert.deepEqual((await run.emit("context", { messages }) as { messages: unknown[] }).messages, original);
	}
	const legacy = [user, { ...empty }, { role: "custom", customType: "rate-limit-retry:continue", content: "Resume" }];
	assert.deepEqual((await run.emit("context", { messages: legacy }) as { messages: unknown[] }).messages, [user]);
	assert.equal(messages.length, original.length + 16, "session history is not mutated");
});

test("opaque Codex recovery resets its budget only after actual output or a new session", async () => {
	const run = harness();
	const failed = () => ({ message: {
		role: "assistant", provider: "openai-codex", stopReason: "error",
		errorMessage: '{"detail":"Bad Request"}', content: [],
	} });
	for (let attempt = 0; attempt < 3; attempt++) {
		assert.ok(await run.emit("message_end", failed()));
		await run.emit("turn_end");
	}
	await run.emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "start" } });
	assert.equal(await run.emit("message_end", failed()), undefined);
	assert.equal(await run.emit("message_end", failed()), undefined, "exhaustion must not rearm the budget");
	await run.emit("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta" } });
	assert.ok(await run.emit("message_end", failed()), "real output rearms recovery");
	await run.emit("turn_end");
	await run.emit("message_end", success());
	assert.ok(await run.emit("message_end", failed()), "a successful response rearms recovery");
	await run.emit("turn_end");
	await run.emit("session_start");
	assert.ok(await run.emit("message_end", failed()));
});

test("Bad Request recovery excludes other providers, detailed errors, partial output, and disabled retries", async () => {
	const run = harness();
	for (const message of [
		{ provider: "openai", errorMessage: '{"detail":"Bad Request"}', content: [] },
		{ provider: "openai-codex", errorMessage: "HTTP 400: invalid request", content: [] },
		{ provider: "openai-codex", errorMessage: '{"detail":"Bad Request","code":"invalid_request"}', content: [] },
		{ provider: "openai-codex", errorMessage: '{"detail":"Invalid tool call"}', content: [] },
		...[
			[{ type: "text", text: "partial" }],
			[{ type: "thinking", thinking: "reasoning" }],
			[{ type: "toolCall", name: "bash" }],
		].map((content) => ({ provider: "openai-codex", errorMessage: '{"detail":"Bad Request"}', content })),
	]) {
		const failed = { message: { role: "assistant", stopReason: "error", ...message } };
		await run.emit("message_start", failed);
		assert.equal(failed.message.stopReason, "error");
		assert.equal(await run.emit("message_end", failed), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
	}
	run.command("off");
	assert.equal(await run.emit("message_end", { message: {
		role: "assistant", provider: "openai-codex", stopReason: "error",
		errorMessage: '{"detail":"Bad Request"}', content: [],
	} }), undefined);
	assert.deepEqual(run.delays, []);
});

test("upstream retry buffer failures recover quietly without discarding output", async () => {
	const run = harness();
	const failed = () => ({ message: {
		role: "assistant", stopReason: "error", errorMessage: upstreamBufferError, content: [],
	} });
	const start = failed();
	await run.emit("message_start", start);
	assert.equal(start.message.stopReason, "pending");
	assert.equal(start.message.errorMessage, undefined);
	const masked = await run.emit("message_end", failed()) as { message: {
		stopReason: string; errorMessage?: string; content: unknown[];
	} };
	assert.equal(masked.message.stopReason, "stop");
	assert.equal(masked.message.errorMessage, undefined);
	assert.deepEqual(masked.message.content, []);
	assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
	assert.deepEqual(run.delays, [2000]);
	await run.emit("message_end", success());
	assert.equal(await run.emit("turn_end"), undefined);
});

test("transient WebSocket closes retry quietly even after thinking on service restart", async () => {
	const run = harness();
	for (let n = 0; n < 6; n++) {
		const error = n % 2 === 0 ? "Error: WebSocket closed 1012" : "WebSocket closed 1000";
		const failed = () => ({ message: {
			role: "assistant", stopReason: "error", errorMessage: error,
			content: [{ type: "thinking", thinking: n === 0 ? "reasoning" : "" }],
		} });
		const start = failed();
		await run.emit("message_start", start);
		assert.equal(start.message.stopReason, "pending");
		assert.equal(start.message.errorMessage, undefined);
		const masked = await run.emit("message_end", failed()) as { message: {
			stopReason: string; errorMessage?: string; content: unknown[];
		} };
		assert.equal(masked.message.stopReason, "stop");
		assert.equal(masked.message.errorMessage, undefined);
		assert.deepEqual(masked.message.content, []);
		assert.equal(run.workingLabels.at(-1), n === 0 ? "Retrying..." : `Retrying for the ${n + 1}${n === 1 ? "nd" : n === 2 ? "rd" : "th"} time...`);
		assert.equal((await run.emit("turn_end") as { continue: boolean }).continue, true);
	}
	assert.deepEqual(run.delays, [2000, 4000, 8000, 16000, 32000, 60000]);
	assert.equal(run.messages.length, 0);
	assert.equal(run.retryStates.at(-1), true);
	await run.emit("message_end", success());
	assert.equal(run.retryStates.at(-1), false);
	assert.equal(await run.emit("turn_end"), undefined);
});

test("only transient WebSocket close codes are suppressed by retry and notify", async () => {
	for (const error of ["WebSocket closed 1000", "Error: WebSocket closed 1006", "Error: WebSocket closed 1012"]) {
		assert.equal(isTransientWebSocketClosure(error), true);
	}
	const run = harness();
	for (const error of ["WebSocket closed 1008", "WebSocket closed 1009 message too big", "WebSocket closed 4001 authentication failed"]) {
		assert.equal(isTransientWebSocketClosure(error), false);
		const failed = { message: { role: "assistant", stopReason: "error", errorMessage: error, content: [] } };
		assert.equal(await run.emit("message_end", failed), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
	}
	assert.deepEqual(run.delays, []);
});

test("HTML provider errors render briefly without dropping partial output or retrying", async () => {
	const run = harness();
	const html = `Error: <html><head><style>lots of CSS</style></head><body><div class="cf-error-details cf-error-504"><h1>Gateway time-out</h1><p>Your IP address: 2.110.88.139</p><li>Ray ID: abc</li><li>Error reference number: 504</li></div></body></html>`;
	const expected = "Model provider returned an HTML error page (HTTP 504).";
	assert.equal(summarizeHtmlError(html), expected);
	assert.equal(summarizeHtmlError("<!doctype html><html><body><div class='cf-error-502'>Bad gateway</div></body></html>"), "Model provider returned an HTML error page (HTTP 502).");
	assert.equal(summarizeHtmlError("<html><body>Unknown failure</body></html>"), "Model provider returned an HTML error page.");
	assert.equal(summarizeHtmlError("Error: <html><p>HTTP 503 unavailable</p></html>"), "Model provider returned an HTML error page (HTTP 503).");
	assert.equal(summarizeHtmlError("A source file contains <html>"), undefined);
	for (const content of [[], [{ type: "text", text: "Partial answer" }]]) {
		const failed = () => ({ message: { role: "assistant", stopReason: "error", errorMessage: html, content } });
		const start = failed();
		await run.emit("message_start", start);
		assert.equal(start.message.errorMessage, expected, "the first frame must not show raw HTML");
		const masked = await run.emit("message_end", failed()) as { message: { stopReason: string; errorMessage: string; content: unknown[] } };
		assert.equal(masked.message.errorMessage, expected);
		assert.equal(masked.message.stopReason, "error");
		assert.deepEqual(masked.message.content, content);
		assert.equal(await run.emit("turn_end"), undefined);
	}
	assert.deepEqual(run.delays, []);
	run.command("off");
	const masked = await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: html, content: [] } }) as { message: { errorMessage: string } };
	assert.equal(masked.message.errorMessage, expected, "formatting works even when retries are disabled");
});

test("other errors and partial retryable responses keep Pi's normal rendering", async () => {
	const run = harness();
	const otherError = { message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 500", content: [] } };
	assert.equal(await run.emit("message_end", otherError), undefined);
	assert.equal(await run.emit("turn_end"), undefined);
	for (const error of [...disconnectedErrors, rateLimited().message.errorMessage, "fetch failed", "WebSocket closed 1000", "Error: WebSocket closed 1012", "Our servers are currently overloaded. Please try again later.", codexError, upstreamBufferError]) {
		const partial = { message: { ...rateLimited().message, errorMessage: error, content: [{ type: "text", text: "partial" }] } };
		assert.equal(await run.emit("message_end", partial), undefined);
		assert.equal(await run.emit("turn_end"), undefined);
	}
	const partialThinking = { message: { role: "assistant", stopReason: "error", errorMessage: "WebSocket closed 1000", content: [{ type: "thinking", thinking: "reasoning" }] } };
	assert.equal(await run.emit("message_end", partialThinking), undefined);
	assert.equal(await run.emit("turn_end"), undefined);
	const toolCall = { message: { role: "assistant", stopReason: "error", errorMessage: "WebSocket closed 1000", content: [{ type: "toolCall", name: "bash" }] } };
	assert.equal(await run.emit("message_end", toolCall), undefined);
	assert.equal(await run.emit("turn_end"), undefined);
	assert.equal(run.workingLabels.length, 0);
});

test("off and abort cancel pending retries", async () => {
	const run = harness(async () => false);
	await run.emit("message_end", rateLimited());
	assert.equal(await run.emit("turn_end"), undefined);
	assert.equal(run.workingLabels.at(-1), undefined);
	run.command("off");
	assert.equal(await run.emit("message_end", rateLimited()), undefined);
	assert.equal(run.workingLabels.at(-1), undefined);
});

test("retry replaces the working spinner even when reasoning resumes", async () => {
	const handlers = new Map<string, Handler[]>();
	const listeners = new Map<string, (data: unknown) => void>();
	let label: string | undefined;
	let visible = false;
	const ctx = {
		signal: new AbortController().signal,
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setHiddenThinkingLabel: (_label: string) => {},
			setWorkingVisible: (value: boolean) => { visible = value; },
			setWorkingMessage: (value?: string) => { label = value; },
		},
	};
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		events: {
			on: (name: string, listener: (data: unknown) => void) => listeners.set(name, listener),
			emit: (name: string, data: unknown) => listeners.get(name)?.(data),
		},
		registerCommand: () => {},
	} as unknown as ExtensionAPI;
	thinkingStatus(pi);
	rateLimitRetry(pi, async () => true);
	const emit = async (name: string, event: unknown = {}) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};
	await emit("session_start");
	await emit("message_update", { message: { content: [{ type: "thinking" }] } });
	assert.equal(label, "Thinking...");
	await emit("message_end", rateLimited());
	assert.equal(label, "Retrying...");
	assert.equal(visible, true);
	await emit("message_update", { message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "start" } });
	assert.equal(label, "Retrying...", "a stream start alone is not proof of recovery");
	await emit("message_update", { message: { role: "assistant", content: [{ type: "thinking" }] }, assistantMessageEvent: { type: "thinking_delta" } });
	assert.equal(label, "Thinking...", "the phase label returns on the first streamed output");
	await emit("message_update", { message: { role: "assistant", content: [{ type: "text" }] }, assistantMessageEvent: { type: "text_delta" } });
	assert.equal(label, "Working...", "the styled fallback returns for text streaming");
	await emit("message_end", success());
	assert.equal(label, "Working...");
});
