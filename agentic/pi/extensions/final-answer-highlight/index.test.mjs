import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters as stripAnsi } from "node:util";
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
describe("final answer highlighting", () => {
after(() => installFinalAnswerHighlight(native, background, () => false));
before(() => assert.equal(installFinalAnswerHighlight(native, background, () => true), true));

function message(content = [{ type: "text", text: "A completed answer." }], stopReason = "stop") {
	return { role: "assistant", content, stopReason };
}
function row(value, padding = 1, hidden = true) {
	return new native.AssistantMessageComponent(value, hidden, native.getMarkdownTheme(), "", padding);
}
function unmark(lines) {
	const first = lines.findIndex((line) => line.includes(backgroundStart));
	const last = lines.findLastIndex((line) => line.includes(backgroundStart));
	const plain = lines.map((line) => line.replaceAll(backgroundStart, "").replaceAll("\x1b[49m", ""));
	if (first !== -1) {
		// Preserve native terminal-zone markers when removing the added bottom padding.
		plain[last - 1] = plain[last].trimEnd() + plain[last - 1];
		plain.splice(last, 1);
		plain.splice(first, 1);
	}
	return plain;
}

test("completed answers gain a full-width background and two padding lines, preserving formatting", () => {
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
		assert.equal(after.length, before.length + 2);
		const padded = after.filter((line) => line.includes(backgroundStart));
		for (const line of [padded[0], padded.at(-1)]) {
			assert.equal(visibleWidth(line), width);
			assert.equal(stripAnsi(line).trim(), "");
		}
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

test("backgrounds preserve native wrapping with zero horizontal padding and on narrow terminals", () => {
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
		assert.equal(installFinalAnswerHighlight(native, other, () => true), true);
		const after = answer.render(80);
		assert.deepEqual(after.map((line) => line.replaceAll(otherStart, backgroundStart)), before);
	} finally {
		installFinalAnswerHighlight(native, background, () => true);
	}
});

test("answers remain renderable while the previous extension context is invalidated during reload", async () => {
	const handlers = new Map();
	const events = new EventEmitter();
	highlightExtension({ events, on(event, handler) { handlers.set(event, [handler]); } });
	const session = native.SessionManager.inMemory(root);
	const value = message();
	session.appendMessage(value);
	const runner = new native.ExtensionRunner(
		[{ path: "final-answer-highlight", handlers }], native.createExtensionRuntime(), root,
		session, undefined,
	);
	runner.setUIContext({ theme }, "interactive");
	const errors = [];
	runner.onError((error) => errors.push(error));
	await runner.emit({ type: "session_start" });
	assert.deepEqual(errors, []);
	const answer = row(value);
	const before = answer.render(80);
	const green = backgroundAnsi(rgbColor(25, 59, 45), theme.getColorMode());
	assert.ok(before.some((line) => line.includes(green)));
	assert.ok(before.every((line) => !line.includes(theme.getBgAnsi("userMessageBg"))));
	runner.invalidate();
	try {
		assert.deepEqual(answer.render(80), before);
	} finally {
		installFinalAnswerHighlight(native, background, () => true);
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

async function startHighlightSession(session = native.SessionManager.inMemory(root)) {
	const handlers = new Map();
	const events = new EventEmitter();
	highlightExtension({ events, on(event, handler) { handlers.set(event, [handler]); } });
	const runner = new native.ExtensionRunner(
		[{ path: "final-answer-highlight", handlers }], native.createExtensionRuntime(), root, session, undefined,
	);
	runner.setUIContext({ theme }, "interactive");
	const errors = [];
	runner.onError((error) => errors.push(error));
	const emit = async (event) => {
		await runner.emit(event);
		assert.deepEqual(errors, []);
	};
	await emit({ type: "session_start", reason: "startup" });
	return { session, emit, events };
}
const greenStart = backgroundAnsi(rgbColor(25, 59, 45), theme.getColorMode());
const highlighted = (answer) => answer.render(80).some((line) => line.includes(greenStart));
const userMessage = (content) => ({ role: "user", content, timestamp: Date.now() });

// A replay may use a projected/cloned message; the public constructor receives its persisted entry id.
function replay(value, id) {
	return new native.AssistantMessageComponent(JSON.parse(JSON.stringify(value)), true, native.getMarkdownTheme(), "", 1, [], id);
}

test("only the latest answer is highlighted; input clears it immediately and completion moves it", async () => {
	const session = native.SessionManager.inMemory(root);
	session.appendMessage(userMessage("First question"));
	const first = message([{ type: "text", text: "First answer" }]);
	const firstId = session.appendMessage(first);
	session.appendMessage(userMessage("Second question"));
	const second = message([{ type: "text", text: "Second answer" }]);
	const secondId = session.appendMessage(second);
	const h = await startHighlightSession(session);
	const firstRow = replay(first, firstId);
	const secondRow = replay(second, secondId);
	try {
		assert.equal(highlighted(firstRow), false);
		assert.equal(highlighted(secondRow), true);
		assert.equal(secondRow.render(80).length, nativeRender.call(secondRow, 80).length + 2);
		await h.emit({ type: "input", text: "Third question", images: [], source: "interactive" });
		// Clearing is not delayed until persistence, a tool call, or the next model response.
		assert.equal(highlighted(secondRow), false);
		assert.deepEqual(secondRow.render(80), nativeRender.call(secondRow, 80));
		const user = userMessage("Third question");
		session.appendMessage(user);
		await h.emit({ type: "agent_start" });
		await h.emit({ type: "message_start", message: user });
		const note = message([{ type: "text", text: "Checking the details" }], "toolUse");
		session.appendMessage(note);
		assert.equal(highlighted(row(note)), false);
		const third = message([{ type: "text", text: "Third answer" }]);
		session.appendMessage(third);
		const thirdRow = row(third);
		assert.equal(highlighted(thirdRow), false);
		await h.emit({ type: "agent_end", messages: [third] });
		assert.equal(highlighted(thirdRow), false);
		await h.emit({ type: "agent_settled", aborted: false });
		assert.equal(highlighted(thirdRow), true);
		assert.equal(thirdRow.render(80).length, nativeRender.call(thirdRow, 80).length + 2);
		assert.equal(highlighted(firstRow), false);
		assert.equal(highlighted(secondRow), false);
		await h.emit({ type: "session_start", reason: "reload" });
		assert.equal(highlighted(thirdRow), true);
		assert.equal(highlighted(secondRow), false);
	} finally {
		installFinalAnswerHighlight(native, background, () => true);
	}
});

test("an unanswered reply or failed run does not restore an older answer's highlight", async () => {
	const h = await startHighlightSession();
	const old = message();
	h.session.appendMessage(old);
	const oldRow = row(old);
	try {
		assert.equal(highlighted(oldRow), true);
		const user = userMessage("Follow-up question");
		await h.emit({ type: "message_start", message: user });
		assert.equal(highlighted(oldRow), false);
		h.session.appendMessage(user);
		await h.emit({ type: "session_start", reason: "reload" });
		assert.equal(highlighted(oldRow), false);
		for (const reason of ["aborted", "error", "length"]) {
			await h.emit({ type: "agent_start" });
			const failure = message([{ type: "text", text: "Partial answer" }], reason);
			h.session.appendMessage(failure);
			await h.emit({ type: "agent_end", messages: [failure] });
			await h.emit({ type: "agent_settled", aborted: reason === "aborted" });
			assert.equal(highlighted(row(failure)), false);
			assert.equal(highlighted(oldRow), false);
		}
	} finally {
		installFinalAnswerHighlight(native, background, () => true);
	}
});

test("history navigation and switching sessions select only the active conversation tail", async () => {
	const h = await startHighlightSession();
	const first = message([{ type: "text", text: "Earlier branch answer" }]);
	const firstId = h.session.appendMessage(first);
	const firstRow = replay(first, firstId);
	h.session.appendMessage(userMessage("Follow-up"));
	const second = message([{ type: "text", text: "Later branch answer" }]);
	const secondId = h.session.appendMessage(second);
	const secondRow = replay(second, secondId);
	try {
		assert.equal(highlighted(secondRow), true);
		assert.equal(highlighted(firstRow), false);
		h.session.branch(firstId);
		await h.emit({ type: "session_tree", newLeafId: firstId, oldLeafId: secondId });
		assert.equal(highlighted(firstRow), true);
		assert.equal(highlighted(secondRow), false);
		h.session.branch(secondId);
		await h.emit({ type: "session_tree", newLeafId: secondId, oldLeafId: firstId });
		assert.equal(highlighted(secondRow), true);
		const replacement = await startHighlightSession();
		assert.equal(highlighted(firstRow), false);
		assert.equal(highlighted(secondRow), false);
		const latest = message([{ type: "text", text: "New session answer" }]);
		replacement.session.appendMessage(latest);
		assert.equal(highlighted(row(latest)), true);
		assert.equal(highlighted(secondRow), false);
	} finally {
		installFinalAnswerHighlight(native, background, () => true);
	}
});

function inputUI(compacting) {
	let redraws = 0;
	let text = "Next question";
	const editor = {
		setText(value) { text = value; },
		getText() { return text; },
		addToHistory() {},
	};
	// Use native input routing, acceptance, and queue methods; no provider request is needed.
	const mode = Object.assign(Object.create(native.InteractiveMode.prototype), {
		defaultEditor: editor, editor,
		runtimeHost: { session: { isCompacting: compacting, isStreaming: false, extensionRunner: { getCommand() {} } } },
		compactionQueuedMessages: [], pendingUserInputs: [],
		ui: { requestRender() { redraws++; } },
		updatePendingMessagesDisplay() {}, showStatus() {}, flushPendingBashComponents() {},
	});
	mode.setupEditorSubmitHandler();
	return { mode, redraws: () => redraws };
}

for (const followUp of [false, true]) {
	test("a reply queued during compaction clears the background before input hooks; followUp=" + followUp, async () => {
		const h = await startHighlightSession();
		const old = message();
		h.session.appendMessage(old);
		const oldRow = row(old);
		const ui = inputUI(true);
		try {
			assert.equal(highlighted(oldRow), true);
			if (followUp) await ui.mode.handleFollowUp();
			else await ui.mode.defaultEditor.onSubmit("Next question");
			assert.equal(highlighted(oldRow), false);
			assert.deepEqual(oldRow.render(80), nativeRender.call(oldRow, 80));
			assert.ok(ui.redraws() > 0);
			// The previous run may settle before the queued reply reaches input hooks.
			await h.emit({ type: "agent_settled", aborted: false });
			assert.equal(highlighted(oldRow), false);
		} finally {
			installFinalAnswerHighlight(native, background, () => true);
		}
	});
}

test("accepted normal input clears the background before settlement-deferred processing", async () => {
	const h = await startHighlightSession();
	const old = message();
	h.session.appendMessage(old);
	const oldRow = row(old);
	const ui = inputUI(false);
	try {
		assert.equal(highlighted(oldRow), true);
		const accepted = ui.mode.getUserInput();
		await ui.mode.defaultEditor.onSubmit("");
		assert.equal(highlighted(oldRow), true);
		await ui.mode.defaultEditor.onSubmit("Next question");
		assert.equal(await accepted, "Next question");
		assert.equal(highlighted(oldRow), false);
		assert.deepEqual(oldRow.render(80), nativeRender.call(oldRow, 80));
		assert.ok(ui.redraws() > 0);
		await h.emit({ type: "agent_settled", aborted: false });
		assert.equal(highlighted(oldRow), false);
		const user = userMessage("Next question");
		h.session.appendMessage(user);
		await h.emit({ type: "agent_start" });
		await h.emit({ type: "message_start", message: user });
		const next = message([{ type: "text", text: "New final answer" }]);
		h.session.appendMessage(next);
		await h.emit({ type: "agent_end", messages: [next] });
		assert.equal(highlighted(row(next)), false);
		await h.emit({ type: "agent_settled", aborted: false });
		assert.equal(highlighted(row(next)), true);
		assert.equal(highlighted(oldRow), false);
	} finally {
		installFinalAnswerHighlight(native, background, () => true);
	}
});


test("multipart answers have one outer padding pair without padding commentary or thinking", () => {
	const first = { type: "text", text: "First part" };
	const second = { type: "text", text: "Second part" };
	const answer = row(message([first, second]), 1, false);
	for (const content of [
		[first, second],
		[first, { type: "thinking", thinking: "Visible reasoning" }, second],
		[first, { ...second, textSignature: JSON.stringify({ phase: "commentary" }) }],
		[{ ...first, textSignature: JSON.stringify({ phase: "commentary" }) }, second],
		[first, second],
	]) {
		answer.updateContent(message(content), false);
		const before = nativeRender.call(answer, 50);
		const after = answer.render(50);
		assert.equal(after.length, before.length + 2);
		assert.deepEqual(unmark(after), before);
		const marked = after.filter((line) => line.includes(backgroundStart));
		assert.equal(stripAnsi(marked[0]).trim(), "");
		assert.equal(stripAnsi(marked.at(-1)).trim(), "");
	}
});

test("background waits never highlight an interim answer as final", async () => {
	const session = native.SessionManager.inMemory(root);
	session.appendMessage(userMessage("Run work"));
	const answer = message([{ type: "text", text: "Job launched" }]);
	session.appendMessage(answer);
	const h = await startHighlightSession(session);
	const component = row(answer);
	h.events.emit("background:state", { owner: "bash", sessionId: session.getSessionId(), count: 1, totalCount: 1 });
	await h.emit({ type: "agent_settled", aborted: false });
	assert.equal(highlighted(component), false);
	h.events.emit("background:state", { owner: "bash", sessionId: session.getSessionId(), count: 0, totalCount: 0 });
	assert.equal(highlighted(component), false, "completion cannot restore the old interim answer");
	await h.emit({ type: "agent_start" });
	const final = message([{ type: "text", text: "Result handled" }]);
	session.appendMessage(final);
	await h.emit({ type: "agent_settled", aborted: false });
	assert.equal(highlighted(row(final)), true);
	await h.emit({ type: "session_shutdown" });
});
});
