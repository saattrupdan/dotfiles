import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, rgbColor, visibleWidth } from "@earendil-works/pi-tui";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(root, "../_outliner/package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false });
const { default: highlightExtension, installFinalAnswerHighlight } = await jiti.import(path.join(root, "index.ts"));
// Exercise the actual CLI module graph, including native Markdown and terminal markers.
const native = await import(pathToFileURL(path.join(getPackageDir(), "dist/bundle/index.js")));
native.initTheme("dark");
const nativeRender = native.AssistantMessageComponent.prototype.render;
const theme = native.InteractiveMode.prototype.createExtensionUIContext.call({}).theme;
const background = (line) => theme.bg("customMessageBg", line);
const backgroundStart = theme.getBgAnsi("customMessageBg");
assert.equal(installFinalAnswerHighlight(native, background), true);

function message(content = [{ type: "text", text: "A completed answer." }], stopReason = "stop") {
	return { role: "assistant", content, stopReason };
}
function row(value, padding = 1, hidden = true) {
	return new native.AssistantMessageComponent(value, hidden, native.getMarkdownTheme(), "", padding);
}
function unmark(lines) {
	return lines.map((line) => line.replaceAll(backgroundStart, "").replaceAll("\x1b[49m", ""));
}

test("completed history answers gain only a full-width background, preserving formatting and spacing", () => {
	const value = message([{ type: "text", text: "Normal **bold**, *italic* and \u0060code\u0060.\n\n- A list item\n- A second item\n\n\u0060\u0060\u0060js\nconst answer = 42;\n\u0060\u0060\u0060" }]);
	const snapshot = JSON.parse(JSON.stringify(value));
	const answer = row(value);
	for (const width of [80, 19, 40]) {
		const before = nativeRender.call(answer, width);
		const after = answer.render(width);
		assert.ok(after.some((line) => line.includes(backgroundStart)));
		for (let index = 0; index < before.length; index++) {
			if (visibleWidth(before[index]) > 0) assert.ok(after[index].includes(backgroundStart));
		}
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

test("a live answer is marked only after completion, with no lasting background if it becomes a tool call", () => {
	const answer = row();
	const value = message();
	answer.updateContent(value, true);
	assert.deepEqual(answer.render(40), nativeRender.call(answer, 40));
	answer.updateContent(value, false);
	assert.ok(answer.render(40).some((line) => line.includes(backgroundStart)));
	answer.updateContent(message([{ type: "text", text: "A note." }], "toolUse"), false);
	assert.deepEqual(answer.render(40), nativeRender.call(answer, 40));
});

test("only answer text is marked, not commentary or expanded thinking", () => {
	const answer = row(message([
		{ type: "thinking", thinking: "Private reasoning" },
		{ type: "text", text: "Progress note", textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }) },
		{ type: "text", text: "Final answer", textSignature: JSON.stringify({ v: 1, id: "answer", phase: "final_answer" }) },
	]), 1, false);
	const lines = answer.render(80);
	assert.ok(lines.some((line) => line.includes(backgroundStart) && line.includes("Final answer")));
	for (const text of ["Private reasoning", "Progress note"]) {
		assert.ok(lines.some((line) => line.includes(text) && !line.includes(backgroundStart)));
	}
	answer.setHideThinkingBlock(true);
	assert.ok(answer.render(80).some((line) => line.includes(backgroundStart) && line.includes("Final answer")));
});

test("backgrounds preserve native wrapping with zero padding and on narrow terminals", () => {
	const answer = row(message([{ type: "text", text: "A long answer with 中文 and emoji 🌳 wrapping across lines." }]), 0);
	for (const width of [80, 17, 7]) {
		const lines = answer.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		assert.deepEqual(unmark(lines), nativeRender.call(answer, width));
	}
	const narrow = row(message());
	for (const width of [1, 2, 3]) assert.deepEqual(unmark(narrow.render(width)), nativeRender.call(narrow, width));
});

test("reload updates the background without stacking styles on existing answers", () => {
	const answer = row(message([{ type: "text", text: "Legacy answer", textSignature: "opaque-provider-signature" }]));
	const before = answer.render(80);
	const other = (line) => theme.bg("toolErrorBg", line);
	const otherStart = theme.getBgAnsi("toolErrorBg");
	try {
		assert.equal(installFinalAnswerHighlight(native, other), true);
		const after = answer.render(80);
		assert.deepEqual(after.map((line) => line.replaceAll(otherStart, backgroundStart)), before);
	} finally {
		installFinalAnswerHighlight(native, background);
	}
});

test("answers remain renderable while the previous extension context is invalidated during reload", async () => {
	const handlers = new Map();
	highlightExtension({ on(event, handler) { handlers.set(event, [handler]); } });
	const runner = new native.ExtensionRunner(
		[{ path: "final-answer-highlight", handlers }], native.createExtensionRuntime(), root,
		native.SessionManager.inMemory(root), undefined,
	);
	runner.setUIContext({ theme }, "interactive");
	const errors = [];
	runner.onError((error) => errors.push(error));
	await runner.emit({ type: "session_start" });
	assert.deepEqual(errors, []);
	const answer = row(message());
	const before = answer.render(80);
	const amber = backgroundAnsi(rgbColor(59, 46, 22), theme.getColorMode());
	assert.ok(before.some((line) => line.includes(amber)));
	assert.ok(before.every((line) => !line.includes(theme.getBgAnsi("userMessageBg"))));
	runner.invalidate();
	try {
		assert.deepEqual(answer.render(80), before);
	} finally {
		installFinalAnswerHighlight(native, background);
	}
});

test("answer backgrounds compose with hidden thinking and grouped tool rows", async () => {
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
	const lines = chat.render(80);
	assert.ok(lines.some((line) => line.includes("2 file chunks")));
	assert.ok(lines.some((line) => line.includes(backgroundStart) && line.includes("Final answer")));
	assert.ok(!lines.some((line) => line.includes("Private reasoning") || line.includes("(...)")));
	answer.setHideThinkingBlock(false);
	const expanded = chat.render(80);
	assert.ok(expanded.some((line) => line.includes("Private reasoning") && !line.includes(backgroundStart)));
	assert.ok(expanded.some((line) => line.includes(backgroundStart) && line.includes("Final answer")));
	assert.deepEqual(value, snapshot);
});
