import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { toolPresentation } from "../_tool-display/presentation.ts";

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

test("codemode requires a brief single-line description alongside code", () => {
	const { tool } = registration();
	assert.ok(tool);
	for (const description of ["Inspecting rendering", "Checking the API validation now"]) {
		assert.ok(Value.Check(tool.parameters, { description, code: "text(42);" }));
	}
	for (const description of [undefined, "", " ", "one two three four five six", "Checking\nrendering", "Checking\trendering", "Checking\x1brendering"]) {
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
	assert.deepEqual(lines(compact.renderCall!(args, theme, context as never)), ["codemode Inspecting rendering"]);
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context as never)), ["✓ codemode executed"]);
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
	const result = { content: [{ type: "text" as const, text: "private error details" }] };
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: false, isPartial: true }, theme, { isError: false } as never)), ["⋯ codemode running"]);
	assert.deepEqual(lines(compact.renderResult!(result, { expanded: false, isPartial: false }, theme, { isError: true } as never)), ["✗ codemode failed"]);
});

test("history and Remote retain the description, including older calls without one", () => {
	const args = { description: "Inspecting rendering", code: "secret script" };
	const result = { content: [{ type: "text" as const, text: "secret output" }] };
	for (const outcome of [undefined, result, { ...result, isError: true }]) {
		const rendered = toolPresentation("codemode", args, outcome, "codemode-history", "/tmp");
		assert.match(rendered, /codemode Inspecting rendering/);
		assert.doesNotMatch(rendered, /secret script|secret output/);
	}
	assert.match(toolPresentation("codemode", { code: "secret script" }, result, "old-call", "/tmp"), /codemode/);
});
