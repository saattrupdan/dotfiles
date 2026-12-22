import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { Container, Text } from "@earendil-works/pi-tui";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(root, "../_outliner/package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false });
const { patchReadGrouping } = await jiti.import(path.join(root, "index.ts"));
const { readCallRenderers, collapseCodemodeRenderers } = await jiti.import(path.join(root, "../_tool-display/renderers.ts"));
const { installCompactCodemodeLayout, installCompactToolSpacing } = await jiti.import(path.join(root, "../codemode-collapse/layout.ts"));
await installCompactCodemodeLayout();
// Exercise the same bundled classes used by the installed CLI, not a second dist/index.js graph.
const native = await import(pathToFileURL(path.join(getPackageDir(), "dist/bundle/index.js")));
native.initTheme("dark");
assert.equal(patchReadGrouping(native), true);
const plain = (lines) => lines.map(stripVTControlCharacters).join("\n");
let nextId = 0;

function harness({ attach = true } = {}) {
	const chat = new Container();
	installCompactToolSpacing(chat, (child) => child instanceof native.ToolExecutionComponent);
	const normalRender = chat.render.bind(chat);
	let redraws = 0;
	const mode = {
		chatContainer: chat,
		ui: { requestRender() { redraws++; } },
		outputPad: 1,
		hideThinkingBlock: true,
		hiddenThinkingLabel: "",
		toolOutputExpanded: false,
		pendingTools: new Map(),
		loadedResourcesContainer: new Container(),
		pendingMessagesContainer: new Container(),
		settingsManager: native.SettingsManager.inMemory({
			terminal: { showImages: false, imageWidthCells: 60 },
			notices: { cacheMisses: false },
		}),
		sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
		getRegisteredToolDefinition: (name) => name === "read" ? readCallRenderers : undefined,
		getMarkdownThemeWithSettings: () => native.getMarkdownTheme(),
		getMarkdownTransformers: () => [],
		showStatus() {},
		isInitialized: true,
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		maybeShowInstallChangeWarning() {},
	};
	for (const name of ["addMessageToChat", "renderSessionEntries", "renderSessionItems", "setToolsExpanded", "handleEvent", "createExtensionUIContext"])
		mode[name] = native.InteractiveMode.prototype[name];
	const context = native.InteractiveMode.prototype.createExtensionUIContext.call(mode);
	if (attach) mode.renderSessionItems([]);
	return { chat, normalRender, mode, context, redraws: () => redraws };
}

function read(h, file = "same.ts", { name = "read", complete = true, error = false, symbol } = {}) {
	const row = new native.ToolExecutionComponent(name, `read-${++nextId}`, { path: file, symbol },
		{ showImages: false, outputPad: 1 }, h.mode.getRegisteredToolDefinition(name), h.mode.ui, process.cwd());
	row.markExecutionStarted();
	if (complete) row.updateResult({ content: [{ type: "text", text: `contents of ${file}` }], isError: error });
	h.chat.addChild(row);
	return row;
}

function assistant(h, content = []) {
	const message = { role: "assistant", content, stopReason: "toolUse" };
	h.mode.addMessageToChat(message);
	return message;
}

function click(h, y = 2, width = 120) {
	const lines = h.chat.render(width);
	return h.chat.handleMouse({ type: "click", button: "left", x: 1, y, width, height: lines.length });
}

test("a single read stays byte-for-byte native", () => {
	const h = harness();
	read(h, "one.ts");
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.match(plain(h.chat.render(120)), /one\.ts/);
});

test("adjacent reads use native title and argument colours and count calls, not paths", () => {
	const h = harness();
	const rows = [read(h), read(h, "same.ts", { symbol: "one" }), read(h, "same.ts", { symbol: "two" })];
	const originalChildren = h.chat.children;
	const lines = h.chat.render(120);
	const theme = h.context.theme;
	assert.match(plain(lines), /read 3 file chunks/);
	assert.ok(lines.join("\n").includes(`${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", "3 file chunks")}`));
	assert.doesNotMatch(plain(lines), /same\.ts|contents/);
	assert.deepEqual(h.chat.children, rows);
	assert.equal(h.chat.children, originalChildren, "projection must not replace the native children array");
	assert.equal(lines.length, 4, "native separator, grey top padding, summary, and grey bottom padding");
	for (const line of lines.slice(1)) assert.ok(line.includes(theme.getBgAnsi("toolSuccessBg")));
	assert.equal(stripVTControlCharacters(lines[1]).trim(), "");
	assert.equal(stripVTControlCharacters(lines[3]).trim(), "");
});

test("running reads group immediately and update their count without exposing paths or output", () => {
	const h = harness();
	read(h, "first.ts");
	read(h, "active.ts", { complete: false });
	assert.equal(plain(h.chat.render(120)).trim(), "read 2 file chunks");
	read(h, "next.ts", { complete: false });
	assert.equal(plain(h.chat.render(120)).trim(), "read 3 file chunks");
});

test("commentary and other tools break groups", () => {
	const h = harness();
	read(h, "a.ts");
	read(h, "b.ts");
	assistant(h, [{ type: "text", text: "Checking the next files." }]);
	read(h, "c.ts");
	read(h, "d.ts", { name: "search" });
	read(h, "e.ts");
	const text = plain(h.chat.render(120));
	assert.equal(text.match(/read 2 file chunks/g)?.length, 1);
	assert.match(text, /Checking the next files/);
	assert.match(text, /c\.ts/);
	assert.match(text, /e\.ts/);
	assert.doesNotMatch(text, /read [345] file chunks/);
});

test("invisible tool-only assistant rows do not interrupt sequential reads", () => {
	const h = harness();
	read(h);
	assistant(h, [{ type: "thinking", thinking: "hidden reasoning" }, { type: "toolCall", id: "next", name: "read", arguments: {} }]);
	read(h);
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
});

test("visible reasoning is preserved and interrupts a group", () => {
	const h = harness();
	read(h, "before.ts");
	assistant(h, [{ type: "thinking", thinking: "visible reasoning" }]);
	h.chat.children.at(-1).setHideThinkingBlock(false);
	read(h, "after.ts");
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.match(plain(h.chat.render(120)), /visible reasoning/);
});

test("failed reads stay visible and split successful runs", () => {
	const h = harness();
	read(h, "a.ts");
	read(h, "b.ts");
	read(h, "failed.ts", { error: true });
	read(h, "d.ts");
	read(h, "e.ts");
	const text = plain(h.chat.render(120));
	assert.equal(text.match(/read 2 file chunks/g)?.length, 2);
	assert.match(text, /failed\.ts/);
	assert.match(text, /contents of failed\.ts/);
});

test("a running group splits as soon as a read fails", () => {
	const h = harness();
	read(h, "a.ts");
	const failed = read(h, "b.ts", { complete: false });
	read(h, "c.ts");
	assert.match(plain(h.chat.render(120)), /read 3 file chunks/);
	failed.updateResult({ content: [{ type: "text", text: "permission denied" }], isError: true });
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.match(plain(h.chat.render(120)), /permission denied/);
});

test("native expand/collapse restores exactly the original calls and outputs", () => {
	const h = harness();
	read(h, "a.ts");
	read(h, "b.ts");
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
	h.mode.setToolsExpanded(true);
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.match(plain(h.chat.render(120)), /contents of a\.ts/);
	assert.match(plain(h.chat.render(120)), /contents of b\.ts/);
	h.mode.setToolsExpanded(false);
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
});

test("clicking a summary expands all its reads and native row clicks still work", () => {
	const h = harness();
	const a = read(h, "a.ts");
	const b = read(h, "b.ts");
	const before = h.redraws();
	assert.equal(click(h)?.handled, true);
	assert.ok(h.redraws() > before);
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.equal(a.expanded, true);
	assert.equal(b.expanded, true);
	assert.equal(click(h, 2)?.handled, true);
	assert.equal(a.expanded, false, "expanded native rows must keep their own click handling");
	assert.equal(b.expanded, true);
	assert.equal(click(h, 0), undefined, "the blank separator is not clickable");
});

test("summary wrapping and mouse coordinates follow terminal width and output padding", () => {
	const h = harness();
	const a = read(h);
	read(h);
	a.setOutputPad(3);
	const lines = h.chat.render(16);
	assert.ok(lines.length > 4);
	assert.equal(click(h, lines.length - 2, 16)?.handled, true);
	assert.equal(a.expanded, true);
	assert.deepEqual(h.chat.render(16), h.normalRender(16));
});

test("native history replay groups without modifying messages, then expands unchanged", () => {
	const h = harness();
	const calls = ["a", "b", "c"].flatMap((id) => [
		{ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }], stopReason: "toolUse" },
		{ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: `output ${id}` }], isError: id === "c" },
	]);
	const before = globalThis.structuredClone(calls);
	h.mode.renderSessionItems(calls);
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
	assert.match(plain(h.chat.render(120)), /c\.ts/);
	assert.match(plain(h.chat.render(120)), /output c/);
	h.mode.setToolsExpanded(true);
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.deepEqual(calls, before);
	h.chat.clear();
	h.mode.setToolsExpanded(false);
	h.mode.renderSessionItems(calls);
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
});

test("native live tool events create, update, and fail grouped reads", async () => {
	const h = harness();
	for (const id of ["a", "b"]) {
		await h.mode.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: { path: `${id}.ts` } });
	}
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
	await h.mode.handleEvent({ type: "tool_execution_end", toolCallId: "a", isError: false,
		result: { content: [{ type: "text", text: "first output" }] } });
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
	await h.mode.handleEvent({ type: "tool_execution_end", toolCallId: "b", isError: true,
		result: { content: [{ type: "text", text: "read failed" }] } });
	assert.doesNotMatch(plain(h.chat.render(120)), /file chunks/);
	assert.match(plain(h.chat.render(120)), /read failed/);
});

test("nested subagent rows are not grouped", () => {
	const h = harness();
	const nested = harness();
	read(nested);
	read(nested);
	// An activity display supplies its own container, not the main transcript drawing adapter.
	const activity = new Container();
	for (const row of nested.chat.children) activity.addChild(row);
	h.chat.addChild(activity);
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
	assert.doesNotMatch(plain(h.chat.render(120)), /file chunks/);
});

test("first loading during /reload attaches to an existing chat with a cached UI context", () => {
	const h = harness({ attach: false });
	read(h, "old-a.ts");
	read(h, "old-b.ts");
	assert.deepEqual(h.chat.render(120), h.normalRender(120), "an existing chat has not been attached yet");
	const entries = ["a", "b"].flatMap((id) => [
		{ type: "message", id: `call-${id}`, timestamp: new Date().toISOString(), message: {
			role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }], stopReason: "toolUse",
		} },
		{ type: "message", id: `result-${id}`, timestamp: new Date().toISOString(), message: {
			role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: `output ${id}` }], isError: false,
		} },
	]);
	h.mode.sessionManager.buildContextEntries = () => entries;
	h.mode.renderSessionEntries = native.InteractiveMode.prototype.renderSessionEntries;
	// handleReloadCommand's beforeSessionStart callback takes this exact rebuild path.
	native.InteractiveMode.prototype.rebuildChatFromMessages.call(h.mode);
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
	h.mode.setToolsExpanded(true);
	assert.deepEqual(h.chat.render(120), h.normalRender(120));
});

test("reload is idempotent and stale private hooks leave Pi unchanged", () => {
	const h = harness();
	read(h);
	read(h);
	const render = h.chat.render;
	assert.equal(patchReadGrouping(native), true);
	h.mode.renderSessionItems([]);
	assert.equal(h.chat.render, render);
	assert.match(plain(h.chat.render(120)), /read 2 file chunks/);
	assert.equal(patchReadGrouping({}), false);
});

test("non-read transcript mouse handlers still receive their native coordinates", () => {
	const h = harness();
	read(h);
	read(h);
	let received;
	const other = new Text("other row", 0, 0);
	other.handleMouse = (event) => { received = event; return { handled: true }; };
	h.chat.addChild(other);
	assert.equal(click(h, 4)?.handled, true);
	assert.equal(received.y, 0);
	assert.equal(received.height, 1);
});

test("compact codemode rows compose with read grouping in history, live updates and rebuilds", () => {
	const h = harness();
	h.mode.getRegisteredToolDefinition = (name) => name === "codemode" ? collapseCodemodeRenderers() : readCallRenderers;
	const intro = { role: "assistant", content: [{ type: "text", text: "Before" }], stopReason: "stop" };
	const call = (id, description) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "codemode", arguments: { description, code: "text(42)" } }], stopReason: "toolUse" });
	const result = (id) => ({ role: "toolResult", toolCallId: id, toolName: "codemode", content: [{ type: "text", text: "full result" }], isError: false });
	const messages = [intro, call("compact-a", "Read files"), result("compact-a"), call("compact-b", "Check changes"), result("compact-b"), { ...intro, content: [{ type: "text", text: "After" }] }];
	const entries = messages.map((message, index) => ({ type: "message", id: String(index), timestamp: new Date(0).toISOString(), message }));
	h.chat.clear();
	h.mode.renderSessionEntries(entries.slice(0, 3));
	assert.deepEqual(plain(h.chat.render(80)).split("\n").map((line) => line.trimEnd()), ["", " Before", "", " ✓ Read files"]);
	h.mode.renderSessionEntries(entries.slice(3));
	const expected = ["", " Before", "", " ✓ Read files", " ✓ Check changes", "", " After"];
	assert.deepEqual(plain(h.chat.render(80)).split("\n").map((line) => line.trimEnd()), expected);
	h.chat.clear();
	h.mode.renderSessionEntries(entries);
	assert.deepEqual(plain(h.chat.render(80)).split("\n").map((line) => line.trimEnd()), expected);
	const y = expected.indexOf(" ✓ Check changes");
	click(h, y, 40);
	assert.match(plain(h.chat.render(40)), /full result/);
	h.mode.setToolsExpanded(true);
	h.mode.setToolsExpanded(false);
	assert.deepEqual(plain(h.chat.render(80)).split("\n").map((line) => line.trimEnd()), expected);
});

const compactedEntry = {
	type: "compaction", id: "compacted", parentId: null, timestamp: new Date(0).toISOString(),
	summary: "Retained session facts", tokensBefore: 207466, firstKeptEntryId: "kept",
};

function compactionHarness(options) {
	const h = harness(options);
	h.mode.defaultEditor = { onEscape() {} };
	h.mode.editor = h.mode.defaultEditor;
	h.mode.session = { thinkingLevel: "off", abortCompaction() {} };
	h.mode.showStatusIndicator = (indicator) => {
		h.mode.activeStatusIndicator = indicator;
		indicator.dispose();
	};
	h.mode.clearStatusIndicator = () => {};
	h.mode.flushCompactionQueue = async () => {};
	for (const name of ["showError", "showStatus", "renderKeptEntriesBelowNotice"]) h.mode[name] = native.InteractiveMode.prototype[name];
	h.mode.sessionManager.buildContextEntries = () => [compactedEntry];
	return h;
}

const transcript = (h, width = 80) => h.chat.render(width).map((line) => stripVTControlCharacters(line).trimEnd());

for (const attach of [false, true]) {
	test("compaction history is muted and compact with native expansion; grouping=" + attach, () => {
		const h = harness({ attach });
		const entry = { type: "message", id: "before", timestamp: compactedEntry.timestamp, message: {
			role: "assistant", content: [{ type: "text", text: "Before" }], stopReason: "stop",
		} };
		h.mode.renderSessionEntries([entry, compactedEntry]);
		assistant(h, [{ type: "text", text: "After" }]);
		assert.deepEqual(transcript(h), ["", " Before", "", " ✓ Session compacted", "", " After"]);
		assert.ok(h.chat.render(80).join("\n").includes(h.context.theme.fg("muted", "✓ Session compacted")));
		const row = h.chat.children.find((child) => child instanceof native.CompactionSummaryMessageComponent);
		assert.ok(row);
		click(h, 3, 80);
		assert.match(plain(h.chat.render(80)), /Retained session facts/);
		h.mode.setToolsExpanded(true);
		h.mode.setToolsExpanded(false);
		assert.deepEqual(transcript(h), ["", " Before", "", " ✓ Session compacted", "", " After"]);
		row.invalidate();
		assert.deepEqual(transcript(h), ["", " Before", "", " ✓ Session compacted", "", " After"]);
	});
}

test("compaction shares separators with codemode rows in both directions", () => {
	const h = harness();
	h.mode.getRegisteredToolDefinition = () => collapseCodemodeRenderers();
	const call = (id) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "codemode", arguments: { description: "Check files", code: "text(42)" } }], stopReason: "toolUse" });
	const result = (id) => ({ role: "toolResult", toolCallId: id, toolName: "codemode", content: [], isError: false });
	h.mode.renderSessionItems([call("before"), result("before")]);
	h.mode.renderSessionEntries([compactedEntry]);
	h.mode.renderSessionItems([call("after"), result("after")]);
	assert.deepEqual(transcript(h), ["", " ✓ Check files", " ✓ Session compacted", " ✓ Check files"]);
	click(h, 2, 40);
	assert.match(plain(h.chat.render(40)), /Retained session facts/);
	h.mode.setToolsExpanded(true);
	h.mode.setToolsExpanded(false);
	assert.deepEqual(transcript(h), ["", " ✓ Check files", " ✓ Session compacted", " ✓ Check files"]);
});

for (const reason of ["manual", "threshold", "overflow"]) {
	test(reason + " compaction updates from pending to success without duplicate rows", async () => {
		const h = compactionHarness();
		assistant(h, [{ type: "text", text: "Before" }]);
		await h.mode.handleEvent({ type: "compaction_start", reason });
		assert.deepEqual(transcript(h), ["", " Before", "", " ⋯ Compacting session"]);
		await h.mode.handleEvent({ type: "compaction_end", reason, result: compactedEntry, aborted: false, willRetry: false });
		assert.deepEqual(transcript(h), ["", " ✓ Session compacted"]);
		h.chat.clear();
		h.mode.renderSessionEntries([compactedEntry]);
		assert.deepEqual(transcript(h), ["", " ✓ Session compacted"]);
	});

	for (const aborted of [false, true]) {
		test(reason + " compaction failure/cancellation replaces pending and preserves diagnostics; aborted=" + aborted, async () => {
			const h = compactionHarness();
			assistant(h, [{ type: "text", text: "Before" }]);
			await h.mode.handleEvent({ type: "compaction_start", reason });
			await h.mode.handleEvent({ type: "compaction_end", reason, result: undefined, aborted, errorMessage: aborted ? undefined : "Summary provider unavailable", willRetry: false });
			assert.deepEqual(transcript(h), ["", " Before", "", " ✗ Session compaction failed"]);
			assert.ok(h.chat.render(80).join("\n").includes(h.context.theme.fg("muted", "✗ Session compaction failed")));
			click(h, 3);
			assert.match(plain(h.chat.render(80)), aborted ? /cancelled/ : /Summary provider unavailable/);
			click(h, 3);
			assert.deepEqual(transcript(h), ["", " Before", "", " ✗ Session compaction failed"]);
		});
	}
}

test("cancelled compaction diagnostics survive later statuses and invalidation", async () => {
	const h = compactionHarness();
	await h.mode.handleEvent({ type: "compaction_start", reason: "threshold" });
	await h.mode.handleEvent({ type: "compaction_end", reason: "threshold", result: undefined, aborted: true, willRetry: false });
	h.mode.showStatus("Unrelated later notification");
	click(h, 1);
	assert.match(plain(h.chat.render(80)), /Compaction cancelled/);
	h.chat.invalidate();
	const rendered = plain(h.chat.render(80));
	assert.match(rendered, /Compaction cancelled/);
	assert.equal(rendered.match(/Unrelated later notification/g)?.length, 1);
});

for (const reason of ["manual", "threshold", "overflow"]) {
	test(reason + " compaction status text stays grey while the spinner follows the editor", async () => {
		const h = compactionHarness();
		const theme = h.context.theme;
		h.mode.editor = { embedWorkingStatus: true, setWorkingStatusIndicator() {} };
		const label = reason === "manual" ? "Compacting context..." : "Auto-compacting...";
		h.mode.editor.borderColor = (text) => theme.fg("thinkingHigh", text);
		await h.mode.handleEvent({ type: "compaction_start", reason });
		const indicator = h.mode.activeStatusIndicator;
		for (const color of ["thinkingHigh", "thinkingXhigh", "thinkingLow"]) {
			h.mode.editor.borderColor = (text) => theme.fg(color, text);
			indicator.invalidate();
			const line = indicator.renderInBorder(120);
			const index = line.indexOf(label);
			assert.notEqual(index, -1);
			// eslint-disable-next-line no-control-regex -- Inspect the rendered label's ANSI foreground.
			const foreground = [...line.slice(0, index).matchAll(/\x1b\[([\d;]*)m/g)].at(-1)?.[0];
			assert.equal(foreground, theme.getFgAnsi("muted"));
			assert.match(line, /to cancel/);
			assert.equal(indicator.renderSpinnerInBorder(20), h.mode.editor.borderColor("⠋"));
		}
	});
}

test("codemode keeps running descriptions orange and completed rows muted, including expansion", () => {
	const h = harness();
	const theme = h.context.theme;
	const row = new native.ToolExecutionComponent("codemode", "colour-transition", { description: "Read files", code: "text(42)" },
		{ showImages: false, outputPad: 1 }, collapseCodemodeRenderers(), h.mode.ui, process.cwd());
	row.markExecutionStarted();
	assert.ok(row.render(80).join("\n").includes(theme.fg("warning", "⋯")));
	assert.ok(row.render(80).join("\n").includes(theme.fg("accent", "Read files")));
	row.setExpanded(true);
	assert.ok(row.render(80).join("\n").includes(theme.fg("accent", "Read files")));
	row.setExpanded(false);
	for (const isError of [false, true]) {
		row.updateResult({ content: [{ type: "text", text: "42" }], isError });
		const label = (isError ? "✗" : "✓") + " Read files";
		assert.ok(row.render(80).join("\n").includes(theme.fg("muted", label)));
		row.setExpanded(true);
		assert.ok(row.render(80).join("\n").includes(theme.fg("muted", "Read files")));
		row.setExpanded(false);
		assert.ok(row.render(80).join("\n").includes(theme.fg("muted", label)));
	}
});

// Older released extensions used boolean guards	and captured the original two-line
// codemode transform. Model that installed adapter, then exercise the real reload hook.
function attachLegacyReadLayout(chat) {
	const attached = Symbol.for("pi.readGroups.compactChat");
	if (chat[attached]) return;
	const render = chat.render.bind(chat);
	chat.render = (width) => {
		const restore = [];
		try {
			for (const child of chat.children) {
				if (!(child instanceof native.ToolExecutionComponent)) continue;
				const original = child.render;
				child.render = function (childWidth) {
					const lines = original.call(this, childWidth);
					return this.toolName === "codemode" && !this.expanded ? lines.slice(0, 2) : lines;
				};
				restore.push(() => { child.render = original; });
			}
			return render(width);
		} finally { for (const reset of restore) reset(); }
	};
	chat[attached] = true;
}

test("reload upgrades the legacy grouped layout instead of clipping the submitted answer", async () => {
	const h = harness({ attach: false });
	attachLegacyReadLayout(h.chat);
	const row = new native.ToolExecutionComponent("codemode", "legacy-question", {description:"Ask question", code:"..."},
		{showImages:false, outputPad:1}, collapseCodemodeRenderers(), h.mode.ui, process.cwd());
	row.updateResult({content:[], details:{questionAnswers:[{question:"Which change?",answer:"Keep the selected change"}]}, isError:false});
	h.chat.addChild(row);
	assert.match(plain(h.chat.render(80)), /Ask question/);
	assert.doesNotMatch(plain(h.chat.render(80)), /Keep the selected change/);
	const children = h.chat.children;
	const proto = Object.create(native.InteractiveMode.prototype);
	const renderItems = native.InteractiveMode.prototype.renderSessionItems;
	proto.renderSessionItems = function (...args) {
		attachLegacyReadLayout(this.chatContainer);
		return renderItems.apply(this, args);
	};
	proto[Symbol.for("pi.readGroups.compactRuntime")] = true;
	const runtime = {...native, InteractiveMode:{prototype:proto}};
	const reload = async () => {
		const fresh = createJiti(import.meta.url, { moduleCache:false });
		const loaded = await fresh.import(path.join(root, "index.ts"));
		assert.equal(loaded.patchReadGrouping(runtime), true);
		proto.renderSessionItems.call(h.mode, []);
	};
	read(h, "first.ts");
	read(h, "second.ts");
	const tail = new native.ToolExecutionComponent("codemode", "after-reads", {description:"After reads", code:"..."},
		{showImages:false, outputPad:1}, collapseCodemodeRenderers(), h.mode.ui, process.cwd());
	tail.updateResult({content:[], isError:false});
	h.chat.addChild(tail);
	let firstReload;
	for (let attempt = 0; attempt < 2; attempt++) {
		await reload();
		const lines = h.chat.render(80);
		assert.match(plain(lines), /Which change[\s\S]*Keep the selected change/);
		assert.ok(lines.find((line) => stripVTControlCharacters(line).includes("Keep the selected change"))
			.includes(h.context.theme.getBgAnsi("userMessageBg")));
		assert.equal(h.chat.children, children);
		if (firstReload) assert.deepEqual(lines, firstReload, "Reload must preserve grouping and compact spacing");
		else firstReload = lines;
	}
	const grouped = h.chat.render(80);
	const groupY = grouped.findIndex((line) => stripVTControlCharacters(line).includes("2 file chunks"));
	assert.ok(groupY > 0);
	h.chat.handleMouse({type:"click",button:"left",x:2,y:groupY,width:80,height:grouped.length});
	assert.match(plain(h.chat.render(80)), /first\.ts/);
	assert.match(plain(h.chat.render(80)), /second\.ts/);
});


test("mixed codemode calls retain their single-line status above the answered question", () => {
	const h = harness();
	const row = new native.ToolExecutionComponent("codemode", "mixed-question", {description:"Checking files and asking", code:"..."},
		{showImages:false, outputPad:1}, collapseCodemodeRenderers(), h.mode.ui, process.cwd());
	h.chat.addChild(row);
	const details = {calls:[{name:"read",status:"ok",args:"unshown arguments"},{name:"question",status:"ok",args:"unshown options"}],
		questionAnswers:[{question:"Which change?", answer:"Keep this change"}]};
	for (const [partial, error, symbol] of [[true,false,"⋯"],[false,false,"✓"],[false,true,"✗"]]) {
		row.updateResult({content:[{type:"text",text:"unshown output"}],details,isError:error}, partial);
		const lines = h.chat.render(80);
		const text = lines.map((line) => stripVTControlCharacters(line).trimEnd());
		assert.deepEqual(text.slice(0, 4), ["", " " + symbol + " Checking files and asking", "", " Which change?"]);
		assert.equal(text.filter((line) => line.includes("Checking files and asking")).length, 1);
		assert.ok(lines[1].includes(partial ? h.context.theme.fg("accent", "Checking files and asking")
			: h.context.theme.fg("muted", symbol + " Checking files and asking")));
		assert.ok(lines.find((line) => stripVTControlCharacters(line).includes("Keep this change"))
			.includes(h.context.theme.getBgAnsi("userMessageBg")));
		assert.doesNotMatch(text.join("\n"), /unshown/);
	}
});
