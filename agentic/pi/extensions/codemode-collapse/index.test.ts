import assert from "node:assert/strict";
import test from "node:test";

import { AssistantMessageComponent, initTheme, ToolExecutionComponent, type ExtensionAPI, type ToolLoadout, type ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { installCompactToolSpacing } from "./layout.ts";
import { Value } from "typebox/value";
import { Type } from "typebox";
import { toolPresentation } from "../_tool-display/presentation.ts";
import { toolRenderers } from "../_tool-display/catalog.ts";
import { stripVTControlCharacters } from "node:util";

import codemodeCollapse from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
const theme = {
	fg: (_color: string, value: string) => value,
	bold: (value: string) => value,
};

function lines(component: { render(width: number): string[] }): string[] {
	return component.render(200).map((line) => line.trimEnd());
}

function registration() {
	let tool: Tool | undefined;
	let resolve: ToolRendererResolver | undefined;
	codemodeCollapse({
		registerTool: (value: Tool) => { tool = value; },
		registerToolRenderer: (value: ToolRendererResolver) => { resolve = value; },
		getSettings: () => ({ codemode: { mode: "only", inlineBudget: 0 } }),
		getAllTools: () => [],
	} as unknown as ExtensionAPI);
	return { tool, resolve: resolve! };
}

function renderer() {
	const { resolve } = registration();
	const original = {
		renderCall: () => new Text("full script", 0, 0),
		renderResult: () => new Text("full result", 0, 0),
	};
	assert.equal(resolve("bash", () => original), original);
	const compact = resolve("codemode", () => original);
	assert.ok(compact?.renderCall);
	assert.ok(compact.renderResult);
	return compact;
}

test("a compact tool row updates from running to completion without a card or output", () => {
	initTheme("dark");
	const row = new ToolExecutionComponent("codemode", "compact", { description: "Read files", code: "secret script" },
		{ showImages: false, outputPad: 0 }, toolRenderers("codemode"), { requestRender() {} } as never, "/tmp");
	const visible = () => row.render(80).map((line) => stripVTControlCharacters(line).trimEnd()).filter(Boolean);
	assert.deepEqual(visible(), ["⋯ Read files"]);
	row.markExecutionStarted();
	assert.deepEqual(visible(), ["⋯ Read files"]);
	row.updateResult({ content: [{ type: "text", text: "secret output" }], isError: false });
	assert.deepEqual(visible(), ["✓ Read files"]);
	row.updateResult({ content: [{ type: "text", text: "private failure" }], isError: true });
	assert.deepEqual(visible(), ["✗ Read files"]);
	// eslint-disable-next-line no-control-regex -- ANSI background escapes must be absent.
	assert.doesNotMatch(row.render(80).join(""), /\x1b\[(?:4[0-7]|10[0-7]|48;)/);
	row.setExpanded(true);
	assert.match(visible().join("\n"), /secret script/);
	assert.match(visible().join("\n"), /private failure/);
	row.setExpanded(false);
	assert.deepEqual(visible(), ["✗ Read files"]);
});

test("codemode requires a brief single-line description alongside code", () => {
	const { tool } = registration();
	assert.ok(tool);
	for (const description of ["Inspecting rendering", "Checking the API validation now", "Check newer pnpm inside and outside clone"]) {
		assert.ok(Value.Check(tool.parameters, { description, code: "text(42);" }));
	}
	for (const description of [undefined, "", " ", "Checking\nrendering", "Checking\trendering", "Checking\x1brendering"]) {
		assert.equal(Value.Check(tool.parameters, { description, code: "text(42);" }), false);
	}
	assert.equal(Value.Check(tool.parameters, { description: "Inspecting rendering" }), false);
});

test("codemode keeps native discovery guidance and executes scripts with options", async () => {
	const { tool } = registration();
	assert.ok(tool?.prepareLoadout);
	const changes = tool.prepareLoadout({
		declared: [], callable: [], registered: [],
		getExposure: () => "direct",
		getNamespace: () => undefined,
		getPromptGuidelines: () => [],
	});
	const description = changes?.descriptions?.codemode ?? "";
	assert.match(description, /description.*1–5 words/);
	assert.match(description, /searchTools/);
	assert.doesNotMatch(description, /input is raw JavaScript/);
	const result = await tool.execute("described-script", {
		description: "Checking script execution",
		code: '// @options: {"max_output_tokens": 200, "timeout_ms": 5000}\ntext("answer");\nreturn 42;',
	}, undefined, undefined, undefined as never);
	assert.notEqual(result.isError, true, JSON.stringify(result));
	const output = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
	assert.match(output, /answer/);
	assert.match(output, /42/);
});

test("codemode shows its description while hiding code and output until expanded", () => {
	const compact = renderer();
	const args = { description: "Inspecting rendering", code: "secret script" };
	const result = { content: [{ type: "text" as const, text: "secret output" }] };
	const context = { expanded: false, isError: false };
	assert.deepEqual(lines(compact.renderCall!(args, theme, context as never)), ["✓ Inspecting rendering"]);
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context as never)), []);
	assert.deepEqual(lines(compact.renderCall!(args, theme, { ...context, expanded: true } as never)), ["Inspecting rendering", "full script"]);
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: true, isPartial: false }, theme, context as never)), ["full result"]);
});

test("expanded codemode falls back to submitted arguments when no upstream renderer exists", () => {
	const { resolve } = registration();
	const compact = resolve("codemode", () => undefined)!;
	const code = "const answer = 42;\ntext(answer);";
	assert.deepEqual(lines(compact.renderCall!({ code }, theme, { expanded: true } as never)),
		["codemode", "code: const answer = 42;", "text(answer);"]);
	const result = { content: [{ type: "text" as const, text: "complete\noutput" }] };
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: true, isPartial: false }, theme, {} as never)),
		["complete", "output"]);
});

test("codemode reports running and failure states without leaking output", () => {
	const compact = renderer();
	const args = { description: "Read files" };
	assert.deepEqual(lines(compact.renderCall!(args, theme, { expanded: false, isPartial: true } as never)), ["⋯ Read files"]);
	assert.deepEqual(lines(compact.renderCall!(args, theme, { expanded: false, isPartial: false, isError: true } as never)), ["✗ Read files"]);
});

test("history and Remote retain the description, including older calls without one", () => {
	const args = { description: "Inspecting rendering", code: "secret script" };
	const result = { content: [{ type: "text" as const, text: "secret output" }] };
	for (const outcome of [undefined, result, { ...result, isError: true }]) {
		const rendered = toolPresentation("codemode", args, outcome, "codemode-history", "/tmp");
		assert.match(rendered, /[⋯✓✗] Inspecting rendering/);
		assert.doesNotMatch(rendered, /secret script|secret output/);
	}
	assert.equal(toolPresentation("codemode", { code: "secret script" }, result, "old-call", "/tmp").trim(), "✓");
});

function completeRow(description: string, id = description) {
	initTheme("dark");
	const row = new ToolExecutionComponent("codemode", id, { description, code: 'text("full output")' },
		{ showImages: false, outputPad: 0 }, toolRenderers("codemode"), { requestRender() {} } as never, "/tmp");
	row.markExecutionStarted();
	row.updateResult({ content: [{ type: "text", text: "full output" }], isError: false });
	return row;
}

function transcriptLines(chat: Container, width = 80) {
	return chat.render(width).map((line) => stripVTControlCharacters(line).trimEnd());
}

function assistant(text: string) {
	return new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never, true, undefined, "", 0);
}

test("adjacent tools share a group while visible messages keep their separator", () => {
	const chat = new Container();
	installCompactToolSpacing(chat);
	installCompactToolSpacing(chat);
	chat.addChild(assistant("Before"));
	const first = completeRow("Read files");
	const second = completeRow("Check changes");
	chat.addChild(first);
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Read files"]);
	const thinking = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "Reasoning" }], stopReason: "toolUse" } as never, true, undefined, "", 0);
	chat.addChild(thinking);
	chat.addChild(second);
	chat.addChild(assistant("After"));
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Read files", "✓ Check changes", "", "After"]);
	thinking.setHideThinkingBlock(false);
	assert.deepEqual(transcriptLines(chat), ["", "Before", "", "✓ Read files", "", "Reasoning", "", "✓ Check changes", "", "After"]);
	thinking.setHideThinkingBlock(true);
	const restored = new Container();
	for (const child of [assistant("Before"), completeRow("Read files"), completeRow("Check changes"), assistant("After")]) restored.addChild(child);
	installCompactToolSpacing(restored);
	assert.deepEqual(transcriptLines(chat), transcriptLines(restored));
	assert.equal(transcriptLines(chat, 8).filter((line) => line.startsWith("✓")).length, 2);
});

test("clicks hit compacted tool rows after resize and expansion", () => {
	const chat = new Container();
	installCompactToolSpacing(chat);
	const first = completeRow("Read files"), second = completeRow("Check changes");
	chat.addChild(first);
	chat.addChild(second);
	assert.deepEqual(transcriptLines(chat), ["", "✓ Read files", "✓ Check changes"]);
	chat.handleMouse({ type: "click", button: "left", x: 1, y: 2, screenX: 1, screenY: 2, width: 40, height: 3, shift: false, alt: false, ctrl: false });
	assert.match(transcriptLines(chat, 40).join("\n"), /full output/);
	const labelRow = transcriptLines(chat, 40).findIndex((line) => line === "Check changes");
	assert.ok(labelRow > 0);
	chat.handleMouse({ type: "click", button: "left", x: 1, y: labelRow, screenX: 1, screenY: labelRow, width: 80, height: 40, shift: false, alt: false, ctrl: false });
	assert.deepEqual(transcriptLines(chat), ["", "✓ Read files", "✓ Check changes"]);
});

function catalogueTool(name: string, parameters: ReturnType<typeof Type.Object>) {
	return { name, label: name, description: "Verbose tool description must stay out", parameters,
		execute: async () => ({ content: [], details: undefined }) };
}

function catalogueLoadout(callable: ToolLoadout["callable"], registered = callable): ToolLoadout {
	return { declared: callable, callable, registered,
		getExposure: () => "direct",
		getNamespace: (name) => name.startsWith("mcp__") ? { name: "fixture_server" } : undefined,
		getPromptGuidelines: () => [] };
}

test("codemode exposes enum choices, nested edit fields and timeout units before calls", () => {
	const { tool } = registration();
	const search = catalogueTool("search", Type.Object({
		query: Type.String(), kind: Type.Optional(Type.Union([Type.Literal("def"), Type.Literal("ref"), Type.Literal("any")])),
	}));
	const edit = catalogueTool("edit", Type.Object({ path: Type.String(), edits: Type.Array(
		Type.Object({ oldText: Type.String(), newText: Type.String() })),
	}));
	const python = catalogueTool("python", Type.Object({
		code: Type.String({ description: "Lengthy code guidance must stay out" }),
		description: Type.String({ description: "Status label guidance must stay out" }),
		timeout: Type.Optional(Type.Number({ description: "Timeout in seconds, default 120.", maximum: 86400 })),
	}));
	const description = tool!.prepareLoadout!(catalogueLoadout([search, edit, python]))?.descriptions?.codemode ?? "";
	assert.match(description, /kind\?: "def" \| "ref" \| "any"/);
	assert.match(description, /edits: Array<\{[^}]*newText: string;[^}]*oldText: string;/);
	assert.match(description, /description: string;/);
	assert.match(description, /Timeout in seconds/);
	assert.match(description, /@maximum 86400/);
	assert.doesNotMatch(description, /Lengthy code guidance|Status label guidance/);
});

test("codemode lists typed callable inputs without prose or private tools", () => {
	const { tool } = registration();
	const read = catalogueTool("read-source", Type.Object({
		path: Type.String({ description: "Verbose argument description must stay out" }),
		symbol: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()),
	}));
	const edit = catalogueTool("edit", Type.Object({ path: Type.String(), edits: Type.Array(
		Type.Object({ oldText: Type.String(), newText: Type.String() })),
	}));
	const ping = catalogueTool("ping", Type.Object({}));
	const remote = catalogueTool("mcp__fixture__operation", Type.Object({ secretArgument: Type.String() }));
	const hidden = catalogueTool("private_only", Type.Object({ privateArgument: Type.String() }));
	const callable = [read, edit, ping, remote];
	const result = tool!.prepareLoadout!(catalogueLoadout(callable, [...callable, hidden]));
	const description = result?.descriptions?.codemode ?? "";
	assert.match(description, /read_source\(args: \{[^}]*path: string;[^}]*symbol\?: string;/);
	assert.match(description, /edit\(args: \{[^\n]*edits: Array</);
	assert.match(description, /ping\(args: \{/);
	assert.match(description, /fixture_server/);
	assert.doesNotMatch(description, /Verbose|private_only|privateArgument|mcp__fixture__operation|secretArgument/);
	assert.ok(result?.hiddenDeclarations?.includes("read-source"));
	assert.match(description, /describeTool/);
});

test("compact signatures track the current callable tools and their argument schemas", () => {
	const { tool } = registration();
	const first = catalogueTool("first", Type.Object({ oldArgument: Type.String() }));
	const second = catalogueTool("second", Type.Object({ currentArgument: Type.Optional(Type.String()) }));
	assert.match(tool!.prepareLoadout!(catalogueLoadout([first]))?.descriptions?.codemode ?? "", /first\(args: \{ oldArgument: string;/);
	const description = tool!.prepareLoadout!(catalogueLoadout([second], [first, second]))?.descriptions?.codemode ?? "";
	assert.match(description, /second\(args: \{ currentArgument\?: string;/);
	assert.doesNotMatch(description, /first\(|oldArgument/);
});
