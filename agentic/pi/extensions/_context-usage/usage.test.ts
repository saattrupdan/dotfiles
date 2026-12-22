import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager, estimateTokens, type ExtensionContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, SystemMessage } from "@earendil-works/pi-ai";
import { displayedContextUsage } from "./usage.ts";

function fixture(hiddenTools = ["read"]) {
	const sessionManager = SessionManager.inMemory();
	const visible: SystemMessage = { role: "system", content: "A short prompt.", timestamp: 0, toolsAdded: [{ name: "codemode", description: "Run code", parameters: { type: "object" } }] };
	const system: SystemMessage = { ...visible, toolsAdded: [...visible.toolsAdded!, { name: "read", description: "Long documentation.".repeat(2000), parameters: { type: "object" } }] };
	sessionManager.appendMessage(system);
	const native = { tokens: estimateTokens(system), contextWindow: 100000, percent: estimateTokens(system) / 1000 };
	const ctx = { sessionManager, getContextUsage: () => native } as unknown as ExtensionContext;
	const pi = { getSettings: () => ({ codemode: { mode: "only" } }), getActiveTools: () => ["codemode", ...hiddenTools],
		getAllTools: () => [{ name: "codemode", exposure: "model-only" }, ...hiddenTools.map(name => ({ name, exposure: "codemode" }))] } as unknown as ExtensionAPI;
	return { sessionManager, ctx, pi, native, visible, system };
}

function assistant(stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return { role: "assistant", content: [], api: "openai-completions", provider: "test", model: "test", timestamp: 1, stopReason,
		usage: { input: 4000, output: 100, cacheRead: 2000, cacheWrite: 50, totalTokens: 6150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

test("fresh conversations display zero without counting system instructions", () => {
	for (const hiddenTools of [["read"], []]) {
		const { ctx, pi, sessionManager } = fixture(hiddenTools);
		assert.deepEqual(displayedContextUsage(ctx, pi), { tokens: 0, contextWindow: 100000, percent: 0 });
		assert.equal(sessionManager.buildSessionProjection().messages.length, 1);
	}
});

test("first prompt usage excludes hidden declarations without changing session history", () => {
	const { ctx, pi, sessionManager, visible } = fixture();
	const prompt = { role: "user" as const, content: "Hi", timestamp: 1 };
	sessionManager.appendMessage(prompt);
	const expected = estimateTokens(visible) + estimateTokens(prompt);
	assert.deepEqual(displayedContextUsage(ctx, pi), { tokens: expected, contextWindow: 100000, percent: expected / 1000 });
	assert.equal(sessionManager.buildSessionProjection().messages[0].role, "system");
	assert.equal((sessionManager.buildSessionProjection().messages[0] as SystemMessage).toolsAdded?.length, 2);
});

test("recorded usage retains cache and output tokens while estimating subsequent messages", () => {
	const { ctx, pi, sessionManager } = fixture();
	sessionManager.appendMessage(assistant());
	sessionManager.appendMessage({ role: "user", content: "Next", timestamp: 2 });
	assert.equal(displayedContextUsage(ctx, pi)?.tokens, 6151);
});

test("hidden tool updates after recorded usage do not inflate the display", () => {
	const { ctx, pi, sessionManager, system } = fixture();
	sessionManager.appendMessage(assistant());
	sessionManager.appendMessage({ ...system, content: "", toolsAdded: system.toolsAdded?.filter(tool => tool.name === "read") });
	assert.equal(displayedContextUsage(ctx, pi)?.tokens, 6150);
});

test("context edits invalidate earlier usage and reestimate visible context", () => {
	const { ctx, pi, sessionManager, visible } = fixture();
	const id = sessionManager.appendMessage({ role: "user", content: "Long message", timestamp: 1 });
	sessionManager.appendMessage(assistant());
	sessionManager.appendContextEdit(id, { content: "Next" });
	assert.equal(displayedContextUsage(ctx, pi)?.tokens, estimateTokens(visible) + 1);
});

test("failed responses never anchor usage", () => {
	const { ctx, pi, sessionManager, visible } = fixture();
	sessionManager.appendMessage(assistant("error"));
	assert.equal(displayedContextUsage(ctx, pi)?.tokens, estimateTokens(visible));
});

test("unknown post-compaction usage and direct-tool profiles keep native behavior", () => {
	const { ctx, pi, native, sessionManager } = fixture([]);
	sessionManager.appendMessage({ role: "user", content: "Hi", timestamp: 1 });
	assert.equal(displayedContextUsage(ctx, pi), native);
	const unknown = { tokens: null, contextWindow: 100000, percent: null };
	assert.equal(displayedContextUsage({ ...ctx, getContextUsage: () => unknown } as ExtensionContext, pi), unknown);
});
