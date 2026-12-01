import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(root, "../_outliner/package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false });
const { default: borderExtension, installFinalAnswerBorder } = await jiti.import(path.join(root, "index.ts"));
// Exercise the actual CLI module graph, including native Markdown and terminal markers.
const native = await import(pathToFileURL(path.join(getPackageDir(), "dist/bundle/index.js")));
native.initTheme("dark");
const nativeRender = native.AssistantMessageComponent.prototype.render;
const accent = "\x1b[38;2;254;128;25m│\x1b[39m";
assert.equal(installFinalAnswerBorder(native, () => accent), true);

function message(content = [{ type: "text", text: "A completed answer." }], stopReason = "stop") {
	return { role: "assistant", content, stopReason };
}
function row(value, padding = 1, hidden = true) {
	return new native.AssistantMessageComponent(value, hidden, native.getMarkdownTheme(), "", padding);
}
function plain(lines) {
	return lines.map(stripVTControlCharacters);
}
function unmark(lines) {
	return lines.map((line) => line.replaceAll(accent + " ", " "));
}

test("completed history answers gain only an accent rail, preserving formatting and spacing", () => {
	const value = message([{ type: "text", text: "Normal **bold**, *italic* and \u0060code\u0060.\n\n- A list item\n- A second item\n\n\u0060\u0060\u0060js\nconst answer = 42;\n\u0060\u0060\u0060" }]);
	const snapshot = JSON.parse(JSON.stringify(value));
	const answer = row(value);
	for (const width of [80, 19, 40]) {
		const before = nativeRender.call(answer, width - 1);
		const after = answer.render(width);
		assert.ok(after.some((line) => line.includes(accent)));
		assert.ok(plain(after).filter((line) => line.trim()).every((line) => line.startsWith("│ ")));
		assert.deepEqual(unmark(after), before);
		assert.equal(after.length, before.length);
		assert.ok(after.every((line) => visibleWidth(line) <= width));
		assert.deepEqual(answer.render(width), after);
	}
	assert.deepEqual(value, snapshot);
});

test("tool-loop notes and incomplete or failed responses stay byte-for-byte native", () => {
	const tool = { type: "toolCall", id: "read-1", name: "read", arguments: { path: "test.ts" } };
	for (const value of [
		message([{ type: "text", text: "Let me inspect that." }, tool], "toolUse"),
		message([{ type: "text", text: "Let me inspect that." }, tool]),
		...["pending", "length", "error", "aborted", "deferred"].map((reason) => message(undefined, reason)),
		message([{ type: "text", text: "A note", textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }) }]),
		message([]),
	]) {
		const answer = row(value);
		assert.deepEqual(answer.render(80), nativeRender.call(answer, 80));
	}
});

test("a live answer is marked only after completion, with no lasting border if it becomes a tool call", () => {
	const answer = row();
	const value = message();
	answer.updateContent(value, true);
	assert.deepEqual(answer.render(40), nativeRender.call(answer, 40));
	answer.updateContent(value, false);
	assert.ok(answer.render(40).some((line) => line.includes(accent)));
	answer.updateContent(message([{ type: "text", text: "A note." }], "toolUse"), false);
	assert.deepEqual(answer.render(40), nativeRender.call(answer, 40));
});

test("only answer text is marked, not commentary or expanded thinking", () => {
	const answer = row(message([
		{ type: "thinking", thinking: "Private reasoning" },
		{ type: "text", text: "Progress note", textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }) },
		{ type: "text", text: "Final answer", textSignature: JSON.stringify({ v: 1, id: "answer", phase: "final_answer" }) },
	]), 1, false);
	const lines = plain(answer.render(80));
	assert.ok(lines.some((line) => line.startsWith("│") && line.includes("Final answer")));
	for (const text of ["Private reasoning", "Progress note"]) {
		assert.ok(lines.some((line) => line.includes(text) && !line.startsWith("│")));
	}
	answer.setHideThinkingBlock(true);
	assert.ok(plain(answer.render(80)).some((line) => line.startsWith("│") && line.includes("Final answer")));
});

test("zero-padding answers wrap inside the rail and narrow terminals remain usable", () => {
	const answer = row(message([{ type: "text", text: "A long answer with 中文 and emoji 🌳 wrapping across lines." }]), 0);
	for (const width of [80, 17, 7]) {
		const lines = answer.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		assert.ok(plain(lines).filter((line) => line.trim()).every((line) => line.startsWith("│ ")));
	}
	const narrow = row(message());
	for (const width of [1, 2, 3]) assert.deepEqual(narrow.render(width), nativeRender.call(narrow, width));
});

test("reload updates the accent without stacking borders on existing answers", () => {
	const answer = row(message([{ type: "text", text: "Legacy answer", textSignature: "opaque-provider-signature" }]));
	const before = answer.render(80);
	const other = "\x1b[34m│\x1b[39m";
	try {
		assert.equal(installFinalAnswerBorder(native, () => other), true);
		const after = answer.render(80);
		assert.deepEqual(after.map((line) => line.replaceAll(other, accent)), before);
	} finally {
		installFinalAnswerBorder(native, () => accent);
	}
});

test("answers remain renderable while the previous extension context is invalidated during reload", async () => {
	const handlers = new Map();
	borderExtension({ on(event, handler) { handlers.set(event, [handler]); } });
	const runner = new native.ExtensionRunner(
		[{ path: "final-answer-border", handlers }], native.createExtensionRuntime(), root,
		native.SessionManager.inMemory(root), undefined,
	);
	runner.setUIContext({ theme: { fg: () => accent } }, "interactive");
	const errors = [];
	runner.onError((error) => errors.push(error));
	await runner.emit({ type: "session_start" });
	assert.deepEqual(errors, []);
	const answer = row(message());
	const before = answer.render(80);
	runner.invalidate();
	try {
		assert.deepEqual(answer.render(80), before);
	} finally {
		installFinalAnswerBorder(native, () => accent);
	}
});

test("answer borders compose with hidden thinking and grouped tool rows", async () => {
	const { default: zeroHiddenThinking } = await jiti.import(path.join(root, "../zero-hidden-thinking/index.ts"));
	await zeroHiddenThinking({ on() {} });
	const { attachReadGroups } = await jiti.import(path.join(root, "../read-groups/grouping.ts"));
	const { Container } = await import("@earendil-works/pi-tui");
	const chat = new Container();
	attachReadGroups(chat, native, {
		theme: () => ({ fg: (_token, text) => text, bold: (text) => text, bg: (_token, text) => text }),
		requestRender() {},
	});
	for (let index = 0; index < 2; index++) {
		const tool = new native.ToolExecutionComponent("read", "read-" + index, { path: "test.ts" },
			{ showImages: false, outputPad: 1 }, undefined, { requestRender() {} }, root);
		tool.updateResult({ content: [{ type: "text", text: "File contents" }] });
		chat.addChild(tool);
	}
	const value = message([
		{ type: "thinking", thinking: "Private reasoning" },
		{ type: "text", text: "Final answer" },
	]);
	const snapshot = JSON.parse(JSON.stringify(value));
	const answer = new native.AssistantMessageComponent(value, true, native.getMarkdownTheme(), "(...)" );
	chat.addChild(answer);
	const lines = plain(chat.render(80));
	assert.ok(lines.some((line) => line.includes("2 file chunks")));
	assert.ok(lines.some((line) => line.startsWith("│") && line.includes("Final answer")));
	assert.ok(!lines.some((line) => line.includes("Private reasoning") || line.includes("(...)")));
	answer.setHideThinkingBlock(false);
	const expanded = plain(chat.render(80));
	assert.ok(expanded.some((line) => line.includes("Private reasoning") && !line.startsWith("│")));
	assert.ok(expanded.some((line) => line.startsWith("│") && line.includes("Final answer")));
	assert.deepEqual(value, snapshot);
});
